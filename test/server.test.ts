import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createControlPlaneServer, type ServerOptions } from "../src/modules/web/server.ts";

interface TestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: unknown;
}

function request(
  port: number,
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: requestPath,
        agent: false,
        headers: {
          Connection: "close",
          ...(raw !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(raw)),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}

function parseSse(text: string): Array<{ event: string; data: string }> {
  const events: Array<{ event: string; data: string }> = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n").filter((line) => line.length > 0 && !line.startsWith(":"));
    if (lines.length === 0) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
    }
    if (dataLines.length > 0) events.push({ event, data: dataLines.join("\n") });
  }
  return events;
}

async function withServer<T>(
  options: ServerOptions,
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const server = createControlPlaneServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  try {
    return await fn(address.port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("GET /api/health returns ok and tool names", async () => {
  await withServer({}, async (port) => {
    const res = await request(port, "GET", "/api/health");
    assert.equal(res.status, 200);
    assert.equal(typeof (res.json as Record<string, unknown>).ok, "boolean");
    assert.equal((res.json as Record<string, unknown>).ok, true);
    assert.equal(typeof (res.json as Record<string, unknown>).version, "string");
    const tools = (res.json as { tools: unknown }).tools;
    assert.ok(Array.isArray(tools));
    assert.equal(tools.length, 14);
    assert.ok(tools.includes("inventory"));
  });
});

test("GET /api/tools returns 14 tools", async () => {
  await withServer({}, async (port) => {
    const res = await request(port, "GET", "/api/tools");
    assert.equal(res.status, 200);
    const tools = (res.json as { tools: unknown[] }).tools;
    assert.equal(tools.length, 14);
    for (const tool of tools) {
      const def = tool as Record<string, unknown>;
      assert.equal(typeof def.name, "string");
      assert.equal(typeof def.description, "string");
    }
  });
});

test("POST /api/tools/nonexistent returns 404 JSON error envelope", async () => {
  await withServer({}, async (port) => {
    const res = await request(port, "POST", "/api/tools/nonexistent", {});
    assert.equal(res.status, 404);
    const json = res.json as { error: { code: string; message: string } };
    assert.equal(json.error.code, "NOT_FOUND");
    assert.match(json.error.message, /Unknown tool/);
  });
});

test("disallowed Origin header returns 403", async () => {
  await withServer({}, async (port) => {
    const res = await request(port, "GET", "/api/health", undefined, {
      Origin: "https://evil.example",
    });
    assert.equal(res.status, 403);
    const json = res.json as { error: { code: string; message: string } };
    assert.equal(json.error.code, "FORBIDDEN_ORIGIN");
    assert.equal(typeof json.error.message, "string");
  });
});

test("POST /api/tools/:name deep-scrubs secret-like values", async () => {
  const fakeResult = {
    text: "password=super-secret token=abc123 Authorization: Bearer def.ghi",
    nested: ["token=xyz789", 42, true, null],
    count: 7,
  };
  await withServer(
    {
      callToolFn: async () => fakeResult,
    },
    async (port) => {
      const res = await request(port, "POST", "/api/tools/inventory", { cluster: "alpha" });
      assert.equal(res.status, 200);
      const json = res.json as {
        ok: boolean;
        tool: string;
        result: {
          text: string;
          nested: unknown[];
          count: number;
        };
      };
      assert.equal(json.ok, true);
      assert.equal(json.tool, "inventory");
      assert.equal(json.result.count, 7);
      assert.equal(json.result.nested[1], 42);
      assert.equal(json.result.nested[2], true);
      assert.equal(json.result.nested[3], null);
      assert.equal(typeof json.result.nested[0], "string");
      assert.equal(res.text.includes("super-secret"), false);
      assert.equal(res.text.includes("abc123"), false);
      assert.equal(res.text.includes("xyz789"), false);
      assert.equal(res.text.includes("def.ghi"), false);
      assert.match(res.text, /<REDACTED>/);
    },
  );
});

test("POST /api/jobs and GET /api/jobs/:id/events stream progress and done", async () => {
  await withServer(
    {
      callToolFn: async (_name, _args, ctx) => {
        ctx?.progress?.({ progress: 1, total: 2, message: "step one" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        ctx?.progress?.({ progress: 2, total: 2, message: "step two" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { ok: true, note: "password=job-secret", count: 2 };
      },
    },
    async (port) => {
      const create = await request(port, "POST", "/api/jobs", {
        tool: "inventory",
        args: { format: "summary" },
      });
      assert.equal(create.status, 202);
      const created = create.json as { jobId: string; tool: string; status: string };
      assert.equal(created.tool, "inventory");
      assert.equal(created.status, "running");
      assert.match(created.jobId, /^[0-9a-f-]{36}$/);

      const stream = await request(port, "GET", `/api/jobs/${created.jobId}/events`);
      assert.equal(stream.status, 200);
      assert.match(String(stream.headers["content-type"]), /text\/event-stream/);
      const events = parseSse(stream.text);
      const names = events.map((event) => event.event);
      assert.ok(names.includes("progress"));
      assert.equal(names[names.length - 1], "done");
      const progressPayloads = events
        .filter((event) => event.event === "progress")
        .map((event) => JSON.parse(event.data) as { progress: number; total?: number; message?: string });
      assert.deepEqual(
        progressPayloads.map((payload) => payload.progress),
        [1, 2],
      );
      const donePayload = JSON.parse(events[events.length - 1]?.data ?? "{}") as {
        type: string;
        result: { ok: boolean; note: string; count: number };
      };
      assert.equal(donePayload.type, "done");
      assert.equal(donePayload.result.ok, true);
      assert.equal(donePayload.result.count, 2);
      assert.equal(stream.text.includes("job-secret"), false);

      const snapshot = await request(port, "GET", `/api/jobs/${created.jobId}`);
      assert.equal(snapshot.status, 200);
      const snap = snapshot.json as {
        jobId: string;
        status: string;
        events: unknown[];
        result?: { count: number };
      };
      assert.equal(snap.jobId, created.jobId);
      assert.equal(snap.status, "done");
      assert.ok(Array.isArray(snap.events));
      assert.equal(snap.result?.count, 2);
    },
  );
});

test("static path traversal attempt is blocked", async () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-web-static-"));
  const staticDir = path.join(root, "static");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), "<html><body>dashboard</body></html>");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ secret: "must-not-leak" }));

  await withServer({ staticDir }, async (port) => {
    const traversal = await request(port, "GET", "/../package.json");
    assert.ok(
      traversal.status === 403 || traversal.status === 404,
      `expected 403/404, got ${traversal.status}`,
    );
    assert.equal(traversal.text.includes("must-not-leak"), false);

    const encoded = await request(port, "GET", "/%2e%2e/package.json");
    assert.ok(encoded.status === 403 || encoded.status === 404);
    assert.equal(encoded.text.includes("must-not-leak"), false);

    const spa = await request(port, "GET", "/dashboard/nodes");
    assert.equal(spa.status, 200);
    assert.match(spa.text, /dashboard/);
  });
});
