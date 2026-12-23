export function consumeToken(location, history) {
  const value = new URLSearchParams(location.hash.slice(1)).get("token");
  history.replaceState(null, "", location.pathname + location.search);
  return value && /^[a-f0-9]{64}$/i.test(value) ? value : null;
}

export function retryDelay(attempt) { return Math.min(10000, 500 * 2 ** Math.min(attempt, 5)); }

export function eventValue(text) {
  try {
    const value = JSON.parse(text);
    return value?.version === 1 && Number.isSafeInteger(value.seq) && value.seq >= 0 && typeof value.observedAt === "string"
      && ["snapshot", "source", "sessions", "heartbeat", "reset"].includes(value.type) ? value : null;
  } catch { return null; }
}

export class SSEParser {
  constructor(onData, limit = 256 * 1024) {
    this.onData = onData;
    this.limit = limit;
    this.line = "";
    this.data = [];
    this.bytes = 0;
    this.cr = false;
  }
  push(chunk) {
    for (const character of chunk) {
      if (this.cr && character === "\n") { this.cr = false; continue; }
      this.cr = character === "\r";
      this.bytes += character.codePointAt(0) > 0xffff ? 4 : character.charCodeAt(0) > 0x7ff ? 3 : character.charCodeAt(0) > 0x7f ? 2 : 1;
      if (this.bytes > this.limit) throw new Error("frame-limit");
      if (character === "\n" || character === "\r") {
        if (!this.line) {
          if (this.data.length) this.onData(this.data.join("\n"));
          this.data = [];
          this.bytes = 0;
        } else if (this.line === "data" || this.line.startsWith("data:")) {
          this.data.push(this.line.slice(5).replace(/^ /, ""));
        }
        this.line = "";
      } else this.line += character;
    }
  }
}

export function connectStream(request, onEvent, onState) {
  let stopped = false, attempt = 0, timer = null, controller = null, watchdog = null;
  let generation = 0;
  async function connect() {
    const current = ++generation;
    controller = new AbortController();
    let lastSequence = -1, snapshotSeen = false;
    let lastFrame = performance.now();
    onState("connecting");
    watchdog = setInterval(() => {
      if (performance.now() - lastFrame > 16000) controller?.abort();
    }, 1000);
    let reader;
    try {
      const response = await request("/api/events", { signal: controller.signal });
      if (!response.body) throw new Error("stream-unavailable");
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SSEParser((text) => {
        const event = eventValue(text);
        if (!event) throw new Error("invalid-frame");
        if (event.type === "reset") throw new Error("stream-reset");
        if (event.seq <= lastSequence) return;
        if (!snapshotSeen && event.type !== "snapshot") throw new Error("snapshot-required");
        lastSequence = event.seq;
        lastFrame = performance.now();
        snapshotSeen = true;
        attempt = 0;
        onState("connected");
        onEvent(event);
      });
      while (!stopped && current === generation) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
    } catch (error) {
      if (error?.message === "unauthorized") {
        stopped = true;
        onState("unauthorized");
      }
    } finally {
      controller?.abort();
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      clearInterval(watchdog);
      if (!stopped && current === generation) {
        onState("disconnected");
        timer = setTimeout(connect, retryDelay(attempt++));
      }
    }
  }
  void connect();
  return () => {
    stopped = true;
    generation++;
    clearTimeout(timer);
    clearInterval(watchdog);
    controller?.abort();
  };
}
