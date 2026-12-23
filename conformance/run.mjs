// 適合試験の実行役です。模擬の LINE と本体をつなぎ、場面を機械で判定します。
// 使い方と引数は scenarios/README.md に書いてあります。
// Node.js の標準の部品だけを使います。置き場の書き方は、OS に依らない形です。
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const AAFC = join(ROOT, "host", "bin", "aafc.mjs");
const SIM_CLI = join(HERE, "sim", "sim-cli.mjs");
const SCENARIO_DIR = join(HERE, "scenarios");
const START_MS = Date.UTC(2030, 0, 12, 3, 15, 0);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function usageError(message) {
  const err = new Error(message);
  err.code = 2;
  return err;
}

function parseArgs(argv) {
  const opts = {
    scenarios: null, list: false, json: false, keep: false,
    workDir: null, workerUrl: null, workerSecrets: null, timeoutMs: 30000, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      i += 1;
      if (i >= argv.length) throw usageError("値が要る指定です: " + a);
      return argv[i];
    };
    if (a === "--scenario") opts.scenarios = take().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--list") opts.list = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--keep") opts.keep = true;
    else if (a === "--work-dir") opts.workDir = resolvePath(take());
    else if (a === "--worker-url") opts.workerUrl = take();
    else if (a === "--worker-secrets") opts.workerSecrets = resolvePath(take());
    else if (a === "--timeout-ms") {
      const n = Number(take());
      if (!Number.isFinite(n) || n <= 0) throw usageError("--timeout-ms は正の数です");
      opts.timeoutMs = n;
    } else if (a === "--help" || a === "-h") opts.help = true;
    else throw usageError("知らない指定です: " + a);
  }
  if ((opts.workerUrl === null) !== (opts.workerSecrets === null)) {
    throw usageError("--worker-url と --worker-secrets は組で指定します");
  }
  if (opts.workerUrl !== null && !/^https?:\/\/[^\s/]+/.test(opts.workerUrl)) {
    throw usageError("--worker-url は http か https で始まる宛先です");
  }
  return opts;
}

const HELP = [
  "使い方: node conformance/run.mjs [指定]",
  "  --scenario S01[,S02]  流す場面を絞ります。省くと全部です。",
  "  --list                 場面の一覧だけを出します。",
  "  --json                 結果を JSON で出します。",
  "  --keep                 作業用の置き場を残します。",
  "  --work-dir <置き場>    作業用の置き場を指定します。",
  "  --worker-url <URL>     置いた受け取り役の宛先を使います。--worker-secrets と組で指定します。",
  "  --worker-secrets <置き場>  置いた受け取り役に入れた 2 つの秘密のファイル(channel-secret・bridge-shared-secret)の置き場です。",
  "  --timeout-ms <数>      1 つの待ちの上限です。既定は 30000 です。",
  "終了コード: 0 = 全部 合格 / 2 = 使い方の誤り / 3 = 測れない / 10 = 不合格が在る",
].join("\n");

// ---------------------------------------------------------------- 小物

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, fn, timeoutMs, intervalMs = 200) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("待ちの上限を過ぎました: " + label);
    await sleep(intervalMs);
  }
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(path, value) {
  const tmp = join(dirname(path), ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex") + ".json");
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* 壊れた行は読み飛ばします */ }
  }
  return out;
}

function listFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

// 場面の紙の中の差し替えです。$名前 は実行の時に決まる値に替えます。
// <U:b*32> の形は、1 字を指定の回数だけ並べた ID の作り物に替えます。
function subst(value, vars) {
  if (typeof value === "string") {
    let s = value.replace(/<([UCR]):([0-9a-f])\*(\d+)>/g, (_, head, ch, n) => head + ch.repeat(Number(n)));
    s = s.replace(/\$([A-Za-z][A-Za-z0-9]*)/g, (whole, name) => {
      if (!(name in vars)) throw new Error("差し替えの値がありません: " + name);
      return String(vars[name]);
    });
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => subst(v, vars));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = subst(v, vars);
    return out;
  }
  return value;
}

// ---------------------------------------------------------------- 受け取り役と橋の代わり
// 既定の形です。受け取り役の契約どおりに、署名を見て橋へ流し、常駐の ack か退避の後に 200 を返します。
// 橋へ届かない間は、受け取り役の中に退避します。
// --worker-url を渡した時は、この代わりを使わず、その受け取り役へつなぎます。

class LocalReceiver {
  constructor({ channelSecret, bridgeSecret, nowMs }) {
    this.channelSecret = channelSecret;
    this.bridgeSecret = bridgeSecret;
    this.nowMs = nowMs;
    this.queue = [];
    this.socket = null;
    this.authed = false;
    this.acks = new Map();
    this.counter = 0;
    this.flushing = false;
  }

  signatureOk(rawBody, header) {
    if (typeof header !== "string" || !header) return false;
    const mac = createHmac("sha256", this.channelSecret).update(rawBody, "utf8").digest("base64");
    const a = Buffer.from(mac, "utf8");
    const b = Buffer.from(header, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async start() {
    this.server = createServer((req, res) => this.onHttp(req, res));
    this.server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    await new Promise((resolve) => this.server.listen(0, "localhost", resolve));
    const port = this.server.address().port;
    const authority = "localhost:" + port;
    this.webhookUrl = ["http:", "", authority, "webhook"].join("/");
    this.bridgeUrl = ["ws:", "", authority, "bridge"].join("/");
    return { webhookUrl: this.webhookUrl, bridgeUrl: this.bridgeUrl };
  }

  async stop() {
    try { this.socket?.destroy(); } catch { /* 閉じる途中は気にしません */ }
    await new Promise((resolve) => this.server.close(resolve));
  }

  onHttp(req, res) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, ["http:", "", "localhost"].join("/"));
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("ok");
        return;
      }
      if (req.method === "POST" && url.pathname === "/webhook") {
        if (!this.signatureOk(raw, req.headers["x-line-signature"])) {
          res.writeHead(401);
          res.end();
          return;
        }
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        if (parsed === null) {
          res.writeHead(400);
          res.end();
          return;
        }
        if (!Array.isArray(parsed.events)) {
          res.writeHead(200);
          res.end();
          return;
        }
        this.deliver(raw).then(
          () => {
            res.writeHead(200);
            res.end();
          },
          () => {
            res.writeHead(503);
            res.end();
          },
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }

  onUpgrade(req, socket, head) {
    const url = new URL(req.url, ["http:", "", "localhost"].join("/"));
    if (url.pathname !== "/bridge") {
      socket.write("HTTP/1.1 426 Upgrade Required\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\nConnection: Upgrade\r\n"
      + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n",
    );
    if (head && head.length) socket.unshift(head);
    this.attach(socket);
  }

  attach(socket) {
    if (this.socket) {
      try { this.socket.destroy(); } catch { /* 古い接続は閉じます */ }
    }
    this.socket = socket;
    this.authed = false;
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const frame = readFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.used);
        this.onFrame(socket, frame);
      }
    });
    const gone = () => {
      if (this.socket === socket) {
        this.socket = null;
        this.authed = false;
      }
    };
    socket.on("close", gone);
    socket.on("error", gone);
  }

  onFrame(socket, frame) {
    if (frame.opcode === 8) {
      socket.end();
      return;
    }
    if (frame.opcode === 9) {
      socket.write(encodeFrame(10, frame.payload));
      return;
    }
    if (frame.opcode !== 1) return;
    const text = frame.payload.toString("utf8");
    if (text === "ping") {
      socket.write(encodeFrame(1, Buffer.from("pong", "utf8")));
      return;
    }
    let msg = null;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "auth") {
      const expect = createHmac("sha256", this.bridgeSecret)
        .update("bridge-auth:v1:" + String(msg.ts), "utf8").digest("base64");
      const a = Buffer.from(expect, "utf8");
      const b = Buffer.from(typeof msg.sig === "string" ? msg.sig : "", "utf8");
      const skewOk = Math.abs(this.nowMs() - Number(msg.ts)) <= 120000;
      if (a.length === b.length && timingSafeEqual(a, b) && skewOk) {
        this.authed = true;
        socket.write(encodeFrame(1, Buffer.from(JSON.stringify({ type: "auth-ok" }), "utf8")));
        void this.flush();
      } else {
        socket.destroy();
      }
      return;
    }
    if (msg.type === "ack" || msg.type === "nack") {
      const entry = this.acks.get(msg.id);
      if (entry) {
        this.acks.delete(msg.id);
        entry(msg.type === "ack");
      }
    }
  }

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.authed && this.socket && this.queue.length > 0) {
        const body = this.queue[0];
        const ok = await this.sendEnvelope(body);
        if (!ok) break;
        this.queue.shift();
      }
    } finally {
      this.flushing = false;
    }
  }

  sendEnvelope(body) {
    return new Promise((resolve) => {
      if (!this.authed || !this.socket) {
        resolve(false);
        return;
      }
      this.counter += 1;
      const id = "d-" + this.counter + "-" + this.nowMs();
      const signature = createHmac("sha256", this.bridgeSecret).update(body, "utf8").digest("base64");
      const envelope = JSON.stringify({ type: "deliver", id, body, signature, receivedAt: this.nowMs() });
      const timer = setTimeout(() => {
        this.acks.delete(id);
        resolve(false);
      }, 10000);
      this.acks.set(id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      try {
        this.socket.write(encodeFrame(1, Buffer.from(envelope, "utf8")));
      } catch {
        clearTimeout(timer);
        this.acks.delete(id);
        resolve(false);
      }
    });
  }

  // 常駐が ack したか、退避に積んだ後に解けます(どちらでも預けた扱いです)。
  async deliver(body) {
    if (this.authed && this.socket && this.queue.length === 0) {
      const ok = await this.sendEnvelope(body);
      if (ok) return true;
    }
    this.queue.push(body);
    void this.flush();
    return false;
  }
}

// 受け取り役の代わりは、別の糸(worker_threads)で動かします。
// 実行役は模擬と本体の命令を終わるまで待って呼ぶので、同じ糸に置くと、その間 Webhook と橋に応えられません。
class ThreadedReceiver {
  constructor({ channelSecret, bridgeSecret, clockBuffer }) {
    this.init = { role: "receiver", channelSecret, bridgeSecret, clockBuffer };
    this.worker = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: this.init });
      this.worker = worker;
      const timer = setTimeout(() => reject(new Error("受け取り役の代わりが始まりませんでした")), 20000);
      worker.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      worker.once("message", (msg) => {
        clearTimeout(timer);
        if (msg && msg.type === "started") resolve(msg.urls);
        else reject(new Error("受け取り役の代わりの返りの形が違います"));
      });
    });
  }

  // 受けた出来事を常駐へ渡し終えたか(橋が つながっていない時は、待っても進まないので渡し終えた扱い)。
  idle() {
    const worker = this.worker;
    if (!worker) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onMessage = (msg) => {
        if (!msg || msg.type !== "state") return;
        worker.off("message", onMessage);
        resolve(!msg.authed || (msg.queue === 0 && msg.acks === 0));
      };
      worker.on("message", onMessage);
      worker.postMessage({ type: "state" });
    });
  }

  async stop() {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    await Promise.race([
      new Promise((resolve) => {
        worker.once("message", resolve);
        worker.postMessage({ type: "stop" });
      }),
      sleep(5000),
    ]);
    await worker.terminate();
  }
}

async function runReceiverThread(init) {
  const clock = new Float64Array(init.clockBuffer);
  const receiver = new LocalReceiver({
    channelSecret: init.channelSecret,
    bridgeSecret: init.bridgeSecret,
    nowMs: () => clock[0],
  });
  const urls = await receiver.start();
  parentPort.on("message", async (msg) => {
    if (msg && msg.type === "state") {
      parentPort.postMessage({
        type: "state",
        authed: Boolean(receiver.authed && receiver.socket),
        queue: receiver.queue.length,
        acks: receiver.acks.size,
      });
      return;
    }
    if (msg && msg.type === "stop") {
      try { await receiver.stop(); } catch { /* 止める途中は気にしません */ }
      parentPort.postMessage({ type: "stopped" });
    }
  });
  parentPort.postMessage({ type: "started", urls });
}

function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buffer.length < offset + 2) return null;
    len = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buffer.length < offset + 8) return null;
    const big = buffer.readBigUInt64BE(offset);
    if (big > BigInt(16 * 1024 * 1024)) throw new Error("frame が大きすぎます");
    len = Number(big);
    offset += 8;
  }
  let mask = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + len) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, used: offset + len };
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

// ---------------------------------------------------------------- 場面の実行

class ScenarioRun {
  constructor(scenario, opts) {
    this.scenario = scenario;
    this.opts = opts;
    this.vars = {};
    this.outputs = [];
    this.failures = [];
    this.host = null;
    this.receiver = null;
    this.simProc = null;
    this.answerCount = 0;
    this.eventCounter = 0;
    // 仮想の時刻は共有の置き場に持ち、別の糸で動く受け取り役の代わりと同じ値を読みます。
    this.clockView = new Float64Array(new SharedArrayBuffer(8));
    // 置いた受け取り役は本物の時刻で橋の認証の時刻を見るので、その時は今の時刻から始めます。
    this.virtualNow = opts.workerUrl ? Math.floor(Date.now() / 1000) * 1000 : START_MS;
  }

  get virtualNow() {
    return this.clockView[0];
  }

  set virtualNow(ms) {
    this.clockView[0] = ms;
  }

  nowIso() {
    return new Date(this.virtualNow).toISOString();
  }

  env() {
    return {
      ...process.env,
      AAFC_HOME: this.home,
      AAFC_TEST_MODE: "1",
      AAFC_NOW: this.nowIso(),
    };
  }

  record(text) {
    if (typeof text === "string" && text) this.outputs.push(text);
  }

  runNode(args, { timeout = 60000 } = {}) {
    const r = spawnSync(process.execPath, args, {
      env: this.env(), encoding: "utf8", timeout, windowsHide: true,
    });
    this.record(r.stdout);
    this.record(r.stderr);
    return r;
  }

  aafc(args, { timeout = 60000 } = {}) {
    return this.runNode([AAFC, ...args], { timeout });
  }

  aafcJson(args, opts) {
    const r = this.aafc([...args, "--json"], opts);
    let data = null;
    try { data = JSON.parse(String(r.stdout || "").trim()); } catch { data = null; }
    return { r, data };
  }

  sim(args, { timeout = 60000 } = {}) {
    const full = [SIM_CLI, ...args];
    if (this.vars.simOrigin) full.push("--sim", this.vars.simOrigin);
    const r = this.runNode(full, { timeout });
    return r;
  }

  simJson(args, opts) {
    const r = this.sim(args, opts);
    let data = null;
    try { data = JSON.parse(String(r.stdout || "").trim().split("\n").pop()); } catch { data = null; }
    return { r, data };
  }

  mustOk(label, r, data) {
    if (r.status !== 0 || (data && data.ok === false)) {
      throw new Error(label + " が通りませんでした (終了コード " + r.status + ")"
        + (data && data.reason ? ": " + data.reason : "")
        + (data && data.detail ? ": " + data.detail : ""));
    }
    return data;
  }

  async setupDirs() {
    const base = this.opts.workDir
      ? join(this.opts.workDir, this.scenario.id)
      : mkdtempSync(join(tmpdir(), "aafc-conf-"));
    this.base = base;
    this.home = join(base, "home");
    this.simWork = join(base, "sim");
    this.filesDir = join(base, "files");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.simWork, { recursive: true });
    mkdirSync(this.filesDir, { recursive: true });
  }

  async startSim() {
    const proc = spawn(process.execPath,
      [SIM_CLI, "serve", "--seed", this.scenario.id, "--work-dir", this.simWork],
      { env: this.env(), windowsHide: true });
    this.simProc = proc;
    const firstLine = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("模擬が始まりませんでした")), 20000);
      proc.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        const idx = buf.indexOf("\n");
        if (idx >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, idx));
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error("模擬が止まりました (終了コード " + code + ")"));
      });
    });
    const info = JSON.parse(firstLine);
    this.vars.simOrigin = info.origin;
    proc.stdout.on("data", (c) => this.record(c.toString("utf8")));
    // 模擬の時計は実の時計に進めた分を足した物です。常駐と命令の時計(AAFC_NOW)は場面の始めの時刻から
    // 進めるので、始めに模擬の時計を同じ時刻まで進めてそろえます(token の期限・返信の窓・月の区切りを同じ時計で見るため)。
    const now = this.simJson(["info"]);
    this.mustOk("模擬の時刻を読む", now.r, now.data);
    const gap = this.virtualNow - Number(now.data?.nowMs);
    if (!Number.isFinite(gap)) throw new Error("模擬の時刻が読めません");
    if (gap > 0) {
      const moved = this.simJson(["advance", "--ms", String(gap)]);
      this.mustOk("模擬の時刻をそろえる", moved.r, moved.data);
    } else {
      // 実の時計が始めの時刻より後なら、模擬は戻せないので、こちらを模擬の時刻に合わせます。
      this.virtualNow = Number(now.data.nowMs);
    }
  }

  async stopSim() {
    if (!this.simProc) return;
    try { this.sim(["shutdown"], { timeout: 10000 }); } catch { /* 止める途中は気にしません */ }
    const proc = this.simProc;
    this.simProc = null;
    await Promise.race([
      new Promise((resolve) => proc.on("exit", resolve)),
      sleep(5000).then(() => { try { proc.kill(); } catch { /* 既に止まっています */ } }),
    ]);
  }

  homePath(rel) {
    return join(this.home, ...rel.split("/"));
  }

  setConfig(dotted, value) {
    const path = this.homePath("config.json");
    const config = readJsonFile(path);
    if (!config) throw new Error("config.json が読めません");
    const parts = dotted.split(".");
    let node = config;
    for (const p of parts.slice(0, -1)) {
      if (!node[p] || typeof node[p] !== "object") node[p] = {};
      node = node[p];
    }
    node[parts[parts.length - 1]] = value;
    writeJsonAtomic(path, config);
    this.config = config;
  }

  getConfig(dotted) {
    const config = readJsonFile(this.homePath("config.json")) || {};
    let node = config;
    for (const p of dotted.split(".")) node = node?.[p];
    return node;
  }

  async startHost() {
    if (this.host) return;
    const child = spawn(process.execPath, [AAFC, "run", "--json"], {
      env: this.env(), windowsHide: true,
    });
    this.host = child;
    child.stdout.on("data", (c) => this.record(c.toString("utf8")));
    child.stderr.on("data", (c) => this.record(c.toString("utf8")));
    await waitFor("常駐の橋の接続", () => {
      if (child.exitCode !== null) throw new Error("常駐が止まりました (終了コード " + child.exitCode + ")");
      const status = readJsonFile(this.homePath("state/status.json"));
      return status && status.bridge && status.bridge.state === "connected" ? status : null;
    }, Math.max(this.opts.timeoutMs, 20000));
  }

  async stopHost() {
    if (!this.host) return;
    const child = this.host;
    this.host = null;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.on("exit", resolve)),
      sleep(10000).then(() => { try { child.kill("SIGKILL"); } catch { /* 既に止まっています */ } }),
    ]);
    await sleep(200);
  }

  async advance(ms) {
    const wasRunning = Boolean(this.host);
    if (wasRunning) await this.stopHost();
    this.virtualNow += ms;
    const { r, data } = this.simJson(["advance", "--ms", String(ms)]);
    this.mustOk("模擬の時刻を進める", r, data);
    if (wasRunning) await this.startHost();
  }

  questionFiles() {
    const dir = this.homePath("state/questions");
    if (!existsSync(dir)) return [];
    // 同じ仮想の秒に開いた質問は番号の頭が同じで、名前の順は乱数の尾で決まります。
    // 出来事の時刻(模擬の時計は進む)・受けた時刻・名前の順に並べ、最後が一番 新しい質問になるようにします。
    const key = (q) => [q.doc.eventTimestamp ?? "", q.doc.receivedAt ?? "", q.name];
    return readdirSync(dir).filter((n) => n.endsWith(".json"))
      .map((name) => ({ name, doc: readJsonFile(join(dir, name)) })).filter((q) => q.doc)
      .sort((x, y) => {
        const a = key(x);
        const b = key(y);
        for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
        return 0;
      })
      .map((q) => q.doc);
  }

  lastQuestion() {
    const all = this.questionFiles();
    return all.length ? all[all.length - 1] : null;
  }

  deliveries() {
    return readJsonl(this.homePath("state/deliveries.jsonl"));
  }

  // 置いた受け取り役の時は中の待ちが見えないので、模擬が送った出来事が常駐の記録に載るまで待ちます。
  // 載らない出来事(署名の違う物・常駐が止まっている間の物)が在っても、上限で次へ進みます。
  async settleRemote() {
    if (!this.host || !this.vars.channelId) return;
    const deadline = Date.now() + Math.min(this.opts.timeoutMs, 10000);
    while (Date.now() < deadline) {
      const { r, data } = this.simJson(["events", this.vars.channelId]);
      if (r.status !== 0) return;
      const sent = (Array.isArray(data) ? data : (data?.events ?? []))
        .map((e) => e?.event?.webhookEventId).filter((id) => typeof id === "string");
      const seen = new Set(this.eventLog().map((row) => row.webhookEventId));
      if (sent.every((id) => seen.has(id))) return;
      await sleep(200);
    }
  }

  eventLog() {
    const dir = this.homePath("state/log");
    if (!existsSync(dir)) return [];
    const out = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
      out.push(...readJsonl(join(dir, name)));
    }
    return out;
  }

  simSent() {
    const { r, data } = this.simJson(["sent", this.vars.channelId]);
    this.mustOk("模擬の送信の記録", r, data);
    return Array.isArray(data) ? data : (data?.sent ?? data?.items ?? []);
  }

  simUsage() {
    const { r, data } = this.simJson(["usage", this.vars.channelId]);
    this.mustOk("模擬の送信数", r, data);
    return data;
  }

  waitItem(kind, timeoutSec = 20) {
    const { r, data } = this.aafcJson(["wait", "--kind", kind, "--timeout", String(timeoutSec)],
      { timeout: (timeoutSec + 15) * 1000 });
    if (r.status !== 0 || !data) {
      throw new Error("wait が通りませんでした (終了コード " + r.status + ")"
        + (data && data.reason ? ": " + data.reason : ""));
    }
    return data;
  }

  answerArgs(id, step) {
    this.answerCount += 1;
    const file = join(this.filesDir, "answer-" + this.answerCount + ".txt");
    writeFileSync(file, subst(step.text, this.vars), "utf8");
    const args = ["answer", id, "--text-file", file];
    for (const [slot, target] of Object.entries(step.mentions || {})) {
      args.push("--mention", slot + "=" + subst(target, this.vars));
    }
    for (const used of step.used || []) args.push("--used", subst(used, this.vars));
    return args;
  }

  async stepSimChannel(step) {
    const args = ["channel", "create", "--name", step.name || "アシスタント"];
    // 置いた受け取り役で流す時は、受け取り役と同じチャネルシークレットを模擬に使わせる。
    if (this.opts.workerSecrets) args.push("--secret-file", join(this.opts.workerSecrets, "channel-secret"));
    if (step.useWebhook) args.push("--use-webhook");
    if (step.allowJoin) args.push("--allow-join-groups");
    const { r, data } = this.simJson(args);
    this.mustOk("チャネルの作成", r, data);
    this.vars.channelId = data.channelId;
    this.vars.botUserId = data.botUserId;
    if (step.as) this.vars[step.as] = data.channelId;
    const sec = this.simJson(["channel", "secret-file", String(data.channelId), "--out", "channel-secret.txt"]);
    this.mustOk("シークレットのファイル", sec.r, sec.data);
    this.channelSecret = readFileSync(join(this.simWork, "channel-secret.txt"), "utf8").trim();
  }

  async stepWriteProvider(step) {
    const file = join(this.filesDir, "context-provider.mjs");
    const history = step.history || {};
    const lines = [
      "import { readFileSync } from \"node:fs\";",
      "const history = " + JSON.stringify(history) + ";",
      "const req = JSON.parse(readFileSync(0, \"utf8\"));",
      "const name = req.conversation && req.conversation.name;",
      "const hit = name && Object.prototype.hasOwnProperty.call(history, name) ? history[name] : null;",
      "if (hit) {",
      "  process.stdout.write(JSON.stringify({ contract: \"context-provider/1\", status: \"ok\",",
      // 取った時刻は、書いた時の仮想の時刻(本体の時計と同じ 2030 年の側)にそろえます。
      "    matchedBy: \"name-exact\", source: \"conformance\", fetchedAt: " + JSON.stringify(new Date(this.virtualNow).toISOString()) + ",",
      "    text: hit.text || \"\", messages: hit.messages || [] }));",
      "} else {",
      "  process.stdout.write(JSON.stringify({ contract: \"context-provider/1\", status: \"unavailable\",",
      "    matchedBy: \"none\", source: null, fetchedAt: null, text: \"\", reasonCode: \"no_match\" }));",
      "}",
      "",
    ];
    writeFileSync(file, lines.join("\n"), "utf8");
    this.vars.providerPath = file;
  }

  async doStep(step) {
    const vars = this.vars;
    switch (step.do) {
      case "sim.channel": await this.stepSimChannel(step); return;
      case "sim.user": {
        const args = ["user", "create"];
        if (step.name) args.push("--name", step.name);
        const { r, data } = this.simJson(args);
        this.mustOk("利用者の作成", r, data);
        vars[step.as] = data.userId;
        return;
      }
      case "sim.group": {
        const args = ["group", "create", "--name", step.name, "--type", step.type || "group"];
        for (const m of step.members || []) args.push("--member", vars[m]);
        const { r, data } = this.simJson(args);
        this.mustOk("グループの作成", r, data);
        vars[step.as] = data.chatId || data.groupId || data.id;
        return;
      }
      case "sim.friend": {
        const { r, data } = this.simJson(["friend", "add", vars.channelId, vars[step.user]]);
        this.mustOk("友だち追加", r, data);
        return;
      }
      case "sim.invite": {
        const { r, data } = this.simJson(["bot", "invite", vars.channelId, vars[step.group]]);
        this.mustOk("グループへの招待", r, data);
        return;
      }
      case "sim.removeBot": {
        const { r, data } = this.simJson(["bot", "remove", vars.channelId, vars[step.group]]);
        this.mustOk("グループからの退出", r, data);
        return;
      }
      case "sim.memberJoin": {
        const { r, data } = this.simJson(["member", "join", vars[step.chat], vars[step.user]]);
        this.mustOk("人の参加", r, data);
        return;
      }
      case "sim.memberLeave": {
        const { r, data } = this.simJson(["member", "leave", vars[step.chat], vars[step.user]]);
        this.mustOk("人の退出", r, data);
        return;
      }
      case "sim.say": {
        const args = ["say", "--chat", vars[step.chat], "--user", vars[step.user], "--text", subst(step.text, vars)];
        if (step.mentionBot) args.push("--mention-bot");
        if (step.mentionAll) args.push("--mention-all");
        if (step.mention) args.push("--mention", vars[step.mention]);
        if (step.kind) args.push("--kind", step.kind);
        if (step.legacyMention) args.push("--legacy-mention");
        if (step.omitSpeaker) args.push("--omit-speaker");
        const { r, data } = this.simJson(args);
        this.mustOk("グループの発話", r, data);
        return;
      }
      case "sim.sayDirect": {
        const args = ["say", "--channel", vars.channelId, "--user", vars[step.user], "--text", subst(step.text, vars)];
        if (step.kind) args.push("--kind", step.kind);
        const { r, data } = this.simJson(args);
        this.mustOk("1 対 1 の発話", r, data);
        return;
      }
      case "sim.redeliverLast": {
        const { r, data } = this.simJson(["events", vars.channelId]);
        this.mustOk("出来事の記録", r, data);
        const events = Array.isArray(data) ? data : (data?.events ?? []);
        if (!events.length) throw new Error("再送する出来事がありません");
        // 模擬の出来事の記録は { event, deliveries } の並びです。
        const last = events[events.length - 1];
        const id = last?.event?.webhookEventId;
        if (typeof id !== "string" || !id) throw new Error("再送する出来事の番号が読めません");
        const again = this.simJson(["redeliver", String(id)]);
        this.mustOk("出来事の再送", again.r, again.data);
        return;
      }
      case "sim.quota": {
        const args = ["channel", "quota", vars.channelId, "--type", step.type || "limited"];
        if (step.value !== undefined) args.push("--value", String(step.value));
        const { r, data } = this.simJson(args);
        this.mustOk("上限の設定", r, data);
        return;
      }
      case "aafc.init": {
        const { r, data } = this.aafcJson(["init", "--test"]);
        this.mustOk("init", r, data);
        vars.assertionKid = null;
        this.publicJwk = data.publicJwk;
        const jwkFile = join(this.filesDir, "public-jwk.json");
        writeFileSync(jwkFile, JSON.stringify(data.publicJwk) + "\n", "utf8");
        vars.jwkFile = jwkFile;
        return;
      }
      case "sim.channelKey": {
        const { r, data } = this.simJson(["channel", "key", vars.channelId, "--jwk-file", vars.jwkFile]);
        this.mustOk("公開鍵の登録", r, data);
        vars.assertionKid = data.kid;
        return;
      }
      case "sim.webhookUrl": {
        const set = this.simJson(["channel", "webhook-url", vars.channelId, vars.webhookUrl]);
        this.mustOk("Webhook の宛先の設定", set.r, set.data);
        const use = this.simJson(["channel", "webhook-use", vars.channelId, "on"]);
        this.mustOk("Webhook の利用を入れる", use.r, use.data);
        const redelivery = this.simJson(["channel", "webhook-redelivery", vars.channelId, "on"]);
        this.mustOk("Webhook の再送を入れる", redelivery.r, redelivery.data);
        return;
      }
      case "receiver.start": {
        if (this.opts.workerUrl) {
          // 置いた受け取り役と同じ橋の鍵を、本体の置き場へ入れる(画面にも記録にも値を出さない)。
          const shared = readFileSync(join(this.opts.workerSecrets, "bridge-shared-secret"), "utf8").trim();
          const target = this.homePath("secrets/bridge-shared-secret");
          writeFileSync(target + ".tmp", shared + "\n", { encoding: "utf8", mode: 0o600 });
          renameSync(target + ".tmp", target);
          vars.webhookUrl = this.opts.workerUrl.replace(/\/$/, "") + "/webhook";
          vars.bridgeUrl = this.opts.workerUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/bridge";
          return;
        }
        const bridgeSecret = readFileSync(this.homePath("secrets/bridge-shared-secret"), "utf8").trim();
        this.receiver = new ThreadedReceiver({
          channelSecret: this.channelSecret,
          bridgeSecret,
          clockBuffer: this.clockView.buffer,
        });
        const urls = await this.receiver.start();
        vars.webhookUrl = urls.webhookUrl;
        vars.bridgeUrl = urls.bridgeUrl;
        return;
      }
      case "config.set": {
        this.setConfig(step.key, subst(step.value, vars));
        return;
      }
      case "host.start": await this.startHost(); return;
      case "host.stop": await this.stopHost(); return;
      case "advance": await this.advance(Number(step.ms)); return;
      case "waitMs": await sleep(Number(step.ms)); return;
      case "aafc.pair": {
        const args = ["pair"];
        if (step.role) args.push("--role", step.role);
        const { r, data } = this.aafcJson(args);
        this.mustOk("pair", r, data);
        vars.pairCode = data.code;
        vars.pairDisplay = data.display;
        if (step.as) vars[step.as] = data.code;
        return;
      }
      case "aafc": {
        const args = (step.args || []).map((a) => subst(a, vars));
        const { r, data } = this.aafcJson(args);
        const expect = step.expectExit ?? 0;
        if (r.status !== expect) {
          throw new Error("命令の終了コードが違います: " + args[0]
            + " (期待 " + expect + "・実際 " + r.status + ")"
            + (data && data.reason ? ": " + data.reason : ""));
        }
        if (step.saveReason) vars[step.saveReason] = data?.reason ?? null;
        return;
      }
      case "answerNext": {
        const item = this.waitItem(step.kind || "question", step.timeoutSec || 20);
        vars.lastItemId = item.id;
        const { r, data } = this.aafcJson(this.answerArgs(item.id, step));
        this.mustOk("answer", r, data);
        await waitFor("配達の記録", () => {
          const rows = this.deliveries().filter((d) => d.id === item.id
            && (d.status === "delivered" || d.status === "ready" || d.status === "failed"));
          return rows.length ? rows : null;
        }, Math.max(this.opts.timeoutMs, 20000));
        vars.lastAnswerId = item.id;
        return;
      }
      case "answerFile": {
        // 命令を通さず、本体の AI と同じく答えのファイルを置き場へ原子的に書きます。常駐が取り込むか、検査で落とすまで待ちます。
        const item = this.waitItem("question", step.timeoutSec || 20);
        vars.lastItemId = item.id;
        const doc = { schema: "aafc-answer/1", id: item.id, text: subst(step.text, vars), answeredAt: this.nowIso() };
        const mentions = {};
        for (const [slot, target] of Object.entries(step.mentions || {})) mentions[slot] = { userId: subst(target, vars) };
        if (Object.keys(mentions).length) doc.mentions = mentions;
        const dir = this.homePath("state/answers");
        mkdirSync(dir, { recursive: true });
        const tmp = join(dir, "." + item.id + ".tmp");
        writeFileSync(tmp, JSON.stringify(doc), "utf8");
        renameSync(tmp, join(dir, item.id + ".json"));
        await waitFor("答えの取り込み", () => !existsSync(join(dir, item.id + ".json")),
          Math.max(this.opts.timeoutMs, 20000));
        return;
      }
      case "answerAttempt": {
        const item = this.waitItem("question", step.timeoutSec || 20);
        vars.lastItemId = item.id;
        const { r, data } = this.aafcJson(this.answerArgs(item.id, step));
        const expect = step.expectExit ?? 4;
        if (r.status !== expect) {
          throw new Error("answer の終了コードが違います (期待 " + expect + "・実際 " + r.status + ")");
        }
        if (step.reason && (!data || data.reason !== step.reason)) {
          throw new Error("answer の理由の語が違います (期待 " + step.reason
            + "・実際 " + (data ? data.reason : "なし") + ")");
        }
        return;
      }
      case "waitTask": {
        const item = this.waitItem("task", step.timeoutSec || 20);
        vars.taskId = item.id;
        vars.lastItemId = item.id;
        return;
      }
      case "task.done": {
        const { r, data } = this.aafcJson(["task", "done", subst(step.id, vars)]);
        this.mustOk("task done", r, data);
        return;
      }
      case "people.set": {
        const userId = vars[step.user];
        const show = this.aafcJson(["people", "show", userId]);
        this.mustOk("people show", show.r, show.data);
        const rev = show.data.person.rev;
        const args = ["people", "set", userId, "--rev", String(rev)];
        const f = step.fields || {};
        if (f.addressAs) args.push("--address-as", f.addressAs);
        if (f.relationToOwner) args.push("--relation", f.relationToOwner);
        if (f.role) args.push("--role", f.role);
        if (f.distance) args.push("--distance", f.distance);
        for (const note of f.notes || []) args.push("--note", note);
        args.push("--basis", step.basis || "provider");
        if (step.basisConversation) args.push("--basis-conversation", vars[step.basisConversation]);
        const { r, data } = this.aafcJson(args);
        this.mustOk("people set", r, data);
        return;
      }
      case "send": {
        this.answerCount += 1;
        const file = join(this.filesDir, "send-" + this.answerCount + ".txt");
        writeFileSync(file, subst(step.text, vars), "utf8");
        const args = ["send", "--to", subst(step.to, vars), "--text-file", file,
          "--priority", step.priority || "normal"];
        for (const [slot, target] of Object.entries(step.mentions || {})) {
          args.push("--mention", slot + "=" + subst(target, vars));
        }
        for (const used of step.used || []) args.push("--used", subst(used, vars));
        const { r, data } = this.aafcJson(args);
        const expect = step.expectExit ?? 0;
        if (r.status !== expect) {
          throw new Error("send の終了コードが違います (期待 " + expect + "・実際 " + r.status + ")"
            + (data && data.reason ? ": " + data.reason : ""));
        }
        if (step.reason && (!data || data.reason !== step.reason)) {
          throw new Error("send の理由の語が違います (期待 " + step.reason
            + "・実際 " + (data ? data.reason : "なし") + ")");
        }
        if (data && data.id) vars.lastOutboxId = data.id;
        return;
      }
      case "provider.write": await this.stepWriteProvider(step); return;
      case "http.webhook": {
        this.eventCounter += 1;
        const body = {
          destination: vars.botUserId,
          events: [{
            type: "message",
            mode: "active",
            timestamp: this.virtualNow,
            source: { type: "user", userId: vars[step.user] },
            webhookEventId: "raw-" + this.scenario.id + "-" + this.eventCounter + "-" + this.virtualNow,
            deliveryContext: { isRedelivery: false },
            replyToken: "raw-token-" + this.eventCounter,
            message: { type: "text", id: "1", text: subst(step.text, vars) },
          }],
        };
        const raw = JSON.stringify(body);
        const headers = { "content-type": "application/json" };
        if (step.signature === "valid") {
          headers["x-line-signature"] = createHmac("sha256", this.channelSecret)
            .update(raw, "utf8").digest("base64");
        } else if (step.signature === "wrong") {
          headers["x-line-signature"] = createHmac("sha256", "wrong-key-for-test")
            .update(raw, "utf8").digest("base64");
        }
        const res = await fetch(vars.webhookUrl, { method: "POST", headers, body: raw });
        await res.text();
        const expect = step.expectStatus ?? 200;
        if (res.status !== expect) {
          throw new Error("Webhook の状態コードが違います (期待 " + expect + "・実際 " + res.status + ")");
        }
        await sleep(500);
        return;
      }
      case "assert": this.doAssert(step); return;
      default: throw new Error("知らない段です: " + step.do);
    }
  }

  check(label, ok, detail) {
    if (!ok) throw new Error("判定が通りませんでした: " + label + (detail ? " (" + detail + ")" : ""));
  }

  doAssert(step) {
    const vars = this.vars;
    switch (step.type) {
      case "accessOwner": {
        const access = readJsonFile(this.homePath("state/access.json"));
        const want = step.present ? vars[step.user] : null;
        this.check("持ち主の登録", (access?.owner ?? null) === want,
          "実際 " + JSON.stringify(access?.owner ?? null));
        return;
      }
      case "accessHas": {
        const access = readJsonFile(this.homePath("state/access.json"));
        const key = step.kind === "group" ? "groups" : step.kind === "room" ? "rooms" : "users";
        const has = Array.isArray(access?.[key]) && access[key].includes(vars[step.var]);
        this.check("許可リストの " + step.kind, has === Boolean(step.present));
        return;
      }
      case "conversationRegisteredBy": {
        const conv = readJsonFile(this.homePath("state/conversations/" + vars[step.var] + ".json"));
        this.check("登録の出どころ", conv?.registeredBy === step.value,
          "実際 " + JSON.stringify(conv?.registeredBy ?? null));
        return;
      }
      case "eventOutcome": {
        const rows = this.eventLog().filter((e) => e.outcome === step.outcome);
        this.check("出来事の記録 " + step.outcome, rows.length === Number(step.count),
          "実際 " + rows.length + " 件");
        return;
      }
      case "eventLogLines": {
        this.check("出来事の記録の行数", this.eventLog().length === Number(step.count),
          "実際 " + this.eventLog().length + " 件");
        return;
      }
      case "eventLogNoText": {
        const bad = this.eventLog().filter((e) => "text" in e);
        this.check("出来事の記録に本文が無い", bad.length === 0);
        return;
      }
      case "questionCount": {
        this.check("質問の数", this.questionFiles().length === Number(step.count),
          "実際 " + this.questionFiles().length + " 件");
        return;
      }
      case "questionFollowUps": {
        const q = this.lastQuestion();
        this.check("追い打ちの数", q && Array.isArray(q.followUps) && q.followUps.length === Number(step.length));
        if (step.includes) {
          this.check("追い打ちの本文", q.followUps.some((f) => String(f.text).includes(step.includes)));
        }
        return;
      }
      case "questionContext": {
        const q = this.lastQuestion();
        const excerpt = q?.contextExcerpt ?? null;
        if (step.includes === null) this.check("文脈の抜粋が無い", excerpt === null);
        if (typeof step.includes === "string") {
          this.check("文脈の抜粋", typeof excerpt === "string" && excerpt.includes(step.includes));
        }
        if (step.excludes) {
          this.check("文脈の混ざりが無い", !(typeof excerpt === "string" && excerpt.includes(step.excludes)));
        }
        return;
      }
      case "contextStatus": {
        const ctx = readJsonFile(this.homePath("state/context/" + vars[step.var] + ".json"));
        this.check("文脈の状態", ctx?.status === step.status,
          "実際 " + JSON.stringify(ctx?.status ?? null));
        return;
      }
      case "questionRoster": {
        const q = this.lastQuestion();
        const entry = (q?.people?.roster || []).find((p) => p.userId === vars[step.user]);
        this.check("質問の名簿に居る", Boolean(entry));
        if (step.distance) this.check("距離感", entry.distance === step.distance);
        if (step.addressAs) this.check("呼び方", entry.addressAs === step.addressAs);
        return;
      }
      case "simSentCount": {
        let rows = this.simSent();
        if (step.kind) rows = rows.filter((s) => s.kind === step.kind);
        if (step.to) rows = rows.filter((s) => s.to === vars[step.to]);
        this.check("模擬の送信の数", rows.length === Number(step.count), "実際 " + rows.length + " 件");
        return;
      }
      case "simSentText": {
        const rows = this.simSent().filter((s) => !step.kind || s.kind === step.kind);
        const texts = [];
        for (const row of rows) {
          for (const m of row.messages || []) if (typeof m.text === "string") texts.push(m.text);
        }
        this.check("模擬の送信の本文", texts.some((t) => t.includes(step.includes)),
          "対象 " + rows.length + " 件");
        return;
      }
      case "simSentMention": {
        const rows = this.simSent();
        const target = vars[step.user];
        const hit = rows.some((s) => JSON.stringify(s.mentions || []).includes(target)
          || (s.messages || []).some((m) => JSON.stringify(m).includes(target)));
        this.check("模擬の送信のメンション", hit);
        return;
      }
      case "simUsage": {
        const usage = this.simUsage();
        const total = usage?.totalUsage ?? usage?.usage ?? null;
        if (step.total !== undefined) this.check("模擬の送信数", total === Number(step.total), "実際 " + total);
        if (step.min !== undefined) this.check("模擬の送信数の下限", typeof total === "number" && total >= Number(step.min), "実際 " + total);
        return;
      }
      case "simRequestsKnown": {
        const { r, data } = this.simJson(["requests", vars.channelId]);
        this.mustOk("模擬の呼び出しの記録", r, data);
        const rows = Array.isArray(data) ? data : (data?.requests ?? []);
        const bad = rows.filter((x) => x.known === false);
        this.check("許す一覧の外の呼び出しが無い", bad.length === 0, "実際 " + bad.length + " 件");
        return;
      }
      case "delivery": {
        const id = step.idFrom === "lastAnswer" ? vars.lastAnswerId : vars.lastItemId;
        const rows = this.deliveries().filter((d) => d.id === id);
        const row = [...rows].reverse().find((d) => d.status === step.status) || rows[rows.length - 1];
        this.check("配達の記録が在る", Boolean(row));
        if (step.status) this.check("配達の状態", row.status === step.status, "実際 " + row.status);
        if (step.via !== undefined) this.check("配達の道", (row.via ?? null) === step.via, "実際 " + row.via);
        if (step.reason !== undefined) this.check("配達の理由", (row.reason ?? null) === step.reason, "実際 " + row.reason);
        if (step.recipients !== undefined) this.check("配達の人数", (row.recipients ?? null) === step.recipients);
        if (step.mentionCount !== undefined) this.check("メンションの数", row.mentionCount === step.mentionCount);
        if (step.usedUser) {
          this.check("頼りにした人", Array.isArray(row.usedPeople) && row.usedPeople.includes(vars[step.usedUser]));
        }
        return;
      }
      case "deliveryCount": {
        const rows = this.deliveries().filter((d) => d.status === step.status);
        this.check("配達の数 " + step.status, rows.length === Number(step.count), "実際 " + rows.length + " 件");
        return;
      }
      case "piggybackStatus": {
        // 見るのは、最後に待ち(配達の状態 ready)になった答えの相乗りの行です。その後に別の答えを書いても変わりません。
        const waited = this.deliveries().filter((d) => d.kind === "answer" && d.status === "ready");
        const id = waited.length ? waited[waited.length - 1].id : null;
        const rows = readJsonl(this.homePath("state/piggyback.jsonl")).filter((p) => p.id === id);
        const row = rows[rows.length - 1];
        this.check("相乗りの状態", row?.status === step.status, "実際 " + (row?.status ?? "なし"));
        return;
      }
      case "ledgerUsed": {
        const dir = this.homePath("state/push-ledger");
        let used = null;
        if (existsSync(dir)) {
          for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
            const ledger = readJsonFile(join(dir, name));
            if (ledger && typeof ledger.used === "number") used = ledger.used;
          }
        }
        if (step.used !== undefined) this.check("台帳の使った数", used === Number(step.used), "実際 " + used);
        if (step.min !== undefined) this.check("台帳の使った数の下限", typeof used === "number" && used >= Number(step.min), "実際 " + used);
        return;
      }
      case "fileExists": {
        this.check("ファイルが在る " + step.home, existsSync(this.homePath(step.home)) === Boolean(step.present));
        return;
      }
      case "pairingAttemptsLeft": {
        const pairing = readJsonFile(this.homePath("state/pairing.json"));
        this.check("ペアリングの残りの試行", pairing?.attemptsLeft === Number(step.value),
          "実際 " + (pairing?.attemptsLeft ?? "なし"));
        return;
      }
      case "rejectionReason": {
        const dir = this.homePath("state/rejections");
        const rows = existsSync(dir)
          ? readdirSync(dir).filter((n) => n.endsWith(".json") && !n.endsWith(".answer.json"))
            .map((n) => readJsonFile(join(dir, n))).filter(Boolean)
          : [];
        this.check("検査の落ちの理由", rows.some((x) => x.reason === step.reason));
        return;
      }
      case "doctorCheck": {
        const { r, data } = this.aafcJson(["doctor", "--stage", String(step.stage)]);
        if (r.status !== 0 && r.status !== 10) throw new Error("doctor が通りませんでした (終了コード " + r.status + ")");
        const found = (data?.checks || []).find((c) => c.id === step.id);
        this.check("doctor の確かめ " + step.id, found?.level === step.level,
          "実際 " + (found?.level ?? "なし"));
        return;
      }
      case "fileMode": {
        if (process.platform === "win32") return; // 権限は OS の既定です
        const st = statSync(this.homePath(step.home));
        const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
        this.check("権限 " + step.home, mode === step.mode, "実際 " + mode);
        return;
      }
      case "fileTextAbsent": {
        let needle = null;
        if (step.valueFrom === "channelSecret") needle = this.channelSecret;
        if (step.valueFrom === "privateKey") {
          const pem = readFileSync(this.homePath("secrets/assertion-private-key.pem"), "utf8");
          needle = pem.split("\n").filter((l) => l.length >= 20).sort((a, b) => b.length - a.length)[0];
        }
        if (step.valueFrom === "accessToken") {
          const cache = readJsonFile(this.homePath("secrets/channel-access-token.json"));
          needle = cache?.accessToken || null;
        }
        if (!needle) throw new Error("探す値が取れませんでした: " + step.valueFrom);
        let haystack = "";
        if (step.scope === "home") {
          for (const f of listFiles(this.home)) {
            if (f.endsWith("assertion-private-key.pem")) continue;
            if (f.endsWith("channel-access-token.json")) continue;
            haystack += readFileSync(f, "utf8") + "\n";
          }
        } else if (step.scope === "simWork") {
          for (const f of listFiles(this.simWork)) haystack += readFileSync(f, "utf8") + "\n";
        } else if (step.scope === "outputs") {
          haystack = this.outputs.join("\n");
        }
        this.check("値が出ていない " + step.valueFrom, !haystack.includes(needle));
        return;
      }
      case "tokenCache": {
        const cache = readJsonFile(this.homePath("secrets/channel-access-token.json"));
        this.check("token の控えが在る", Boolean(cache));
        const issued = Date.parse(cache.issuedAt);
        const expires = Date.parse(cache.expiresAt);
        const days = (expires - issued) / 86400000;
        this.check("token の期限", days > 0 && days <= Number(step.maxDays || 30), "実際 " + days + " 日");
        this.check("token の鍵の ID", cache.keyId === this.getConfig("line.assertionKid"));
        if (step.saveIssued) vars.tokenIssuedAt = cache.issuedAt;
        return;
      }
      case "tokenReissued": {
        const cache = readJsonFile(this.homePath("secrets/channel-access-token.json"));
        this.check("token の出し直し", Boolean(cache) && vars.tokenIssuedAt
          && Date.parse(cache.issuedAt) > Date.parse(vars.tokenIssuedAt),
          "前 " + vars.tokenIssuedAt + "・今 " + (cache?.issuedAt ?? "なし"));
        return;
      }
      default: throw new Error("知らない判定です: " + step.type);
    }
  }

  async run() {
    await this.setupDirs();
    try {
      await this.startSim();
      for (const step of this.scenario.steps || []) {
        // 受け取り役の代わりは、常駐の返事(ack・nack)か退避の後に Webhook へ 200 を返します。
        // 退避に積んだ物は裏で常駐へ渡し直すので、次の段の前に、渡し終えるまで待ちます。
        if (this.receiver) await waitFor("常駐へ渡し終える", () => this.receiver.idle(), this.opts.timeoutMs, 50);
        else if (this.opts.workerUrl) await this.settleRemote();
        await this.doStep(step);
      }
      // 場面の終わりは、常駐と模擬を止めます。
      return { id: this.scenario.id, title: this.scenario.title, ok: true, failures: [] };
    } catch (err) {
      return { id: this.scenario.id, title: this.scenario.title, ok: false, failures: [String(err.message || err)] };
    } finally {
      try { await this.stopHost(); } catch { /* 終わりの片付けです */ }
      try { if (this.receiver) await this.receiver.stop(); } catch { /* 終わりの片付けです */ }
      try { await this.stopSim(); } catch { /* 終わりの片付けです */ }
      if (!this.opts.keep && !this.opts.workDir && this.base) {
        try { rmSync(this.base, { recursive: true, force: true }); } catch { /* 一時の置き場です */ }
      }
    }
  }
}

// ---------------------------------------------------------------- 入口

function loadScenarios() {
  if (!existsSync(SCENARIO_DIR)) return [];
  return readdirSync(SCENARIO_DIR).filter((n) => n.endsWith(".json")).sort()
    .map((n) => JSON.parse(readFileSync(join(SCENARIO_DIR, n), "utf8")));
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(String(err.message || err) + "\n" + HELP + "\n");
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  const scenarios = loadScenarios();
  if (opts.list) {
    for (const s of scenarios) process.stdout.write(s.id + "\t" + s.title + "\n");
    return 0;
  }
  if (!existsSync(AAFC) || !existsSync(SIM_CLI)) {
    process.stderr.write("測れません: 本体か模擬が見当たりません\n");
    return 3;
  }
  const targets = opts.scenarios
    ? scenarios.filter((s) => opts.scenarios.includes(s.id))
    : scenarios;
  if (opts.scenarios && targets.length !== opts.scenarios.length) {
    process.stderr.write("使い方の誤り: 知らない場面が含まれます\n");
    return 2;
  }
  const results = [];
  const unmeasured = [];
  for (const scenario of targets) {
    // 時刻を進める場面は、置いた受け取り役の時刻を進められないので、その時は測りません。
    if (opts.workerUrl && (scenario.steps || []).some((step) => step.do === "advance")) {
      unmeasured.push({ id: scenario.id, title: scenario.title, reason: "置いた受け取り役では時刻を進められません" });
      continue;
    }
    const run = new ScenarioRun(scenario, opts);
    results.push(await run.run());
  }
  const failed = results.filter((r) => !r.ok);
  if (opts.json) {
    process.stdout.write(JSON.stringify({
      ok: failed.length === 0 && unmeasured.length === 0,
      total: results.length + unmeasured.length,
      passed: results.length - failed.length,
      failed: failed.length,
      unmeasured: unmeasured.length,
      results,
      unmeasuredScenarios: unmeasured,
    }, null, 2) + "\n");
  } else {
    for (const r of results) {
      process.stdout.write((r.ok ? "合格 " : "不合格 ") + r.id + " " + r.title + "\n");
      for (const f of r.failures) process.stdout.write("  " + f + "\n");
    }
    for (const u of unmeasured) process.stdout.write("測れない " + u.id + " " + u.title + "\n  " + u.reason + "\n");
    process.stdout.write("合格 " + (results.length - failed.length) + " / " + (results.length + unmeasured.length) + "\n");
  }
  if (failed.length) return 10;
  return unmeasured.length ? 3 : 0;
}

if (isMainThread) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(String(err && err.message ? err.message : err) + "\n");
      process.exitCode = 3;
    },
  );
} else if (workerData && workerData.role === "receiver") {
  runReceiverThread(workerData).catch((err) => {
    process.stderr.write(String(err && err.message ? err.message : err) + "\n");
    process.exitCode = 3;
  });
}
