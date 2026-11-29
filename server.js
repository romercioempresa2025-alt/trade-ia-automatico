const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, "trade-data.json");
const BINANCE_REST = "https://api.binance.com/api/v3/klines";
const BINANCE_WS = "wss://stream.binance.com:9443/ws/btcusdt@kline_5m";

// Esta versão é SOMENTE simulador. Não envia ordens à Binance.
const CONFIG = {
  startingBalance: 1000,
  positionFraction: 0.1,
  stopPct: 0.01,
  targetPct: 0.015,
  feePct: 0.001,
  minVolumeRatio: 1.2,
};

const HEARTBEAT_TIMEOUT_MS = 30000;

let state = loadState();
let candles5 = [];
let candles15 = [];
let latestPrice = null;
let lastSignal = { decision: "CARREGANDO", score: 0, reasons: [] };
let socket;
let reconnectTimer;

// O robô sempre inicia desligado quando o servidor reinicia.
let tradingEnabled = false;
let lastHeartbeat = 0;

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (
      saved &&
      typeof saved.balance === "number" &&
      Array.isArray(saved.trades)
    ) {
      return saved;
    }
    return freshState();
  } catch {
    return freshState();
  }
}

function freshState() {
  return {
    balance: CONFIG.startingBalance,
    initialBalance: CONFIG.startingBalance,
    position: null,
    trades: [],
    updatedAt: new Date().toISOString(),
  };
}

function saveState() {
  state.updatedAt = new Date().toISOString();
  const tempFile = DATA_FILE + ".tmp";
  fs.writeFileSync(tempFile, JSON.stringify(state, null, 2));
  fs.renameSync(tempFile, DATA_FILE);
}

function updateControlTimeout() {
  if (tradingEnabled && Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
    tradingEnabled = false;
    lastHeartbeat = 0;
    console.log(
      "Robô desligado: aplicativo não enviou confirmação de atividade."
    );
  }
}

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }
  return value;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  const rs = gains / period / (losses / period);
  return 100 - 100 / (1 + rs);
}

function emaSeries(values, period) {
  const output = Array(values.length).fill(null);
  if (values.length < period) return output;
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  output[period - 1] = value;
  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
    output[i] = value;
  }
  return output;
}

function macdHistogram(values) {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  const line = fast
    .map((value, index) =>
      value === null || slow[index] === null ? null : value - slow[index]
    )
    .filter((value) => value !== null);
  if (line.length < 9) return null;
  return line[line.length - 1] - ema(line, 9);
}

function analyze() {
  if (candles5.length < 60 || candles15.length < 60) return lastSignal;

  const closes5 = candles5.map((candle) => candle.close);
  const closes15 = candles15.map((candle) => candle.close);
  const ema9 = ema(closes5, 9);
  const ema21 = ema(closes5, 21);
  const ema20_15 = ema(closes15, 20);
  const ema50_15 = ema(closes15, 50);
  const rsiValue = rsi(closes5, 14);
  const macdValue = macdHistogram(closes5);

  if (
    [ema9, ema21, ema20_15, ema50_15, rsiValue, macdValue].some(
      (v) => v === null
    )
  ) {
    return lastSignal;
  }

  const volumes = candles5.slice(-21, -1).map((candle) => candle.volume);
  const averageVolume =
    volumes.reduce((a, b) => a + b, 0) / (volumes.length || 1);
  const volumeRatio = averageVolume
    ? candles5[candles5.length - 1].volume / averageVolume
    : 0;

  const last = candles5[candles5.length - 1];
  const previous = candles5[candles5.length - 2];

  const trend = ema20_15 > ema50_15;
  const emaBull = ema9 > ema21;
  const rsiOk = rsiValue >= 50 && rsiValue <= 65;
  const macdOk = macdValue > 0;
  const volumeOk = volumeRatio >= CONFIG.minVolumeRatio;
  const breakout = last.close > previous.high;

  const checks = [trend, emaBull, rsiOk, macdOk, volumeOk, breakout];
  const score = Math.round(
    (checks.filter(Boolean).length / checks.length) * 100
  );

  const reasons = [
    `Tendência 15m: ${trend ? "favorável" : "não favorável"}`,
    `EMA9 acima da EMA21: ${emaBull ? "sim" : "não"}`,
    `RSI ${rsiValue.toFixed(1)}: ${ rsiOk ? "dentro da faixa 50–65" : "fora da faixa 50–65" }`,
    `MACD: ${macdOk ? "positivo" : "não positivo"}`,
    `Volume relativo ${volumeRatio.toFixed(2)}x: ${ volumeOk ? "suficiente" : "baixo" }`,
    `Rompimento da máxima anterior: ${ breakout ? "confirmado" : "não confirmado" }`,
  ];

  lastSignal = {
    decision: checks.every(Boolean) ? "COMPRA SIMULADA" : "AGUARDAR",
    score,
    reasons,
    indicators: {
      rsi: +rsiValue.toFixed(2),
      ema9: +ema9.toFixed(2),
      ema21: +ema21.toFixed(2),
      macd: +macdValue.toFixed(4),
      volumeRatio: +volumeRatio.toFixed(2),
      trend: trend ? "Alta" : "Baixa",
    },
    candleTime: last.closeTime,
  };

  return lastSignal;
}

function closePosition(price, reason, time) {
  const position = state.position;
  if (!position) return;

  const exitValue = position.quantity * price;
  const exitFee = exitValue * CONFIG.feePct;
  const gross = (price - position.entryPrice) * position.quantity;
  const net = gross - position.entryFee - exitFee;

  state.balance += exitValue - exitFee;
  state.trades.unshift({
    openedAt: position.openedAt,
    closedAt: time || new Date().toISOString(),
    entryPrice: position.entryPrice,
    exitPrice: price,
    quantity: position.quantity,
    result: net,
    reason,
    won: net > 0,
  });

  state.position = null;
  saveState();
  console.log(`Posição simulada encerrada: ${reason} em ${price}`);
}

function monitorOpenPosition(price, time) {
  const position = state.position;
  if (!position || !Number.isFinite(price)) return;

  // A proteção é monitorada mesmo com o botão do robô desligado.
  if (price <= position.stopPrice) {
    closePosition(position.stopPrice, "STOP", time);
  } else if (price >= position.targetPrice) {
    closePosition(position.targetPrice, "ALVO", time);
  }
}

function openPosition(price, time) {
  if (state.position || state.balance <= 0 || !tradingEnabled) return;

  const allocation = state.balance * CONFIG.positionFraction;
  const entryFee = allocation * CONFIG.feePct;
  const quantity = (allocation - entryFee) / price;
  const totalCost = quantity * price + entryFee;

  if (totalCost > state.balance) return;

  state.balance -= totalCost;
  state.position = {
    openedAt: time || new Date().toISOString(),
    entryPrice: price,
    quantity,
    entryFee,
    stopPrice: price * (1 - CONFIG.stopPct),
    targetPrice: price * (1 + CONFIG.targetPct),
  };
  saveState();
  console.log(`Compra simulada aberta em ${price}`);
}

function processClosedCandle(candle) {
  latestPrice = candle.close;
  analyze();
  updateControlTimeout();

  // Desligado: não abre novas posições. A posição existente continua protegida
  // por monitorOpenPosition(), chamado em cada atualização de preço do WebSocket.
  if (
    !state.position &&
    tradingEnabled &&
    lastSignal.decision === "COMPRA SIMULADA"
  ) {
    openPosition(candle.close, new Date(candle.closeTime).toISOString());
  }
}

function parseKline(kline) {
  return {
    openTime: kline[0],
    open: +kline[1],
    high: +kline[2],
    low: +kline[3],
    close: +kline[4],
    volume: +kline[5],
    closeTime: kline[6],
  };
}

async function loadCandles(interval, limit = 200) {
  const url = `${BINANCE_REST}?symbol=BTCUSDT&interval=${interval}&limit=${limit}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Binance HTTP ${response.status}`);
  const rows = await response.json();
  return rows.slice(0, -1).map(parseKline);
}

async function initialize() {
  try {
    candles5 = await loadCandles("5m");
    candles15 = await loadCandles("15m");
    latestPrice = candles5.at(-1)?.close ?? null;
    analyze();
    connectSocket();
  } catch (error) {
    console.error("Falha ao carregar candles:", error.message);
    setTimeout(initialize, 10000);
  }
}

function connectSocket() {
  clearTimeout(reconnectTimer);

  try {
    socket = new WebSocket(BINANCE_WS);

    socket.on("open", () => console.log("Binance WebSocket conectado"));

    socket.on("message", async (raw) => {
      try {
        const message = JSON.parse(raw.toString());
        const kline = message.k;
        if (!kline) return;

        latestPrice = +kline.c;

        // Protege uma posição aberta em cada atualização de preço,
        // inclusive quando o aplicativo está fechado ou o robô está desligado.
        monitorOpenPosition(latestPrice, new Date().toISOString());

        if (kline.x) {
          const candle = parseKline([
            kline.t,
            kline.o,
            kline.h,
            kline.l,
            kline.c,
            kline.v,
            kline.T,
          ]);

          candles5.push(candle);
          if (candles5.length > 250) candles5.shift();

          processClosedCandle(candle);

          if ((kline.T + 1) % (15 * 60 * 1000) < 5 * 60 * 1000) {
            try {
              candles15 = await loadCandles("15m");
            } catch (error) {
              console.error(
                "Falha ao atualizar candles de 15m:",
                error.message
              );
            }
          }
        }
      } catch (error) {
        console.error("Mensagem inválida do WebSocket:", error.message);
      }
    });

    socket.on("close", () => {
      console.log("WebSocket desconectado; tentando reconectar...");
      reconnectTimer = setTimeout(connectSocket, 5000);
    });

    socket.on("error", (error) => console.error("WebSocket:", error.message));
  } catch (error) {
    reconnectTimer = setTimeout(connectSocket, 5000);
  }
}

function sendJson(response, object, status = 200) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(object));
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10000) {
        reject(new Error("Corpo da requisição muito grande"));
        request.destroy();
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");

  if (request.method === "GET" && url.pathname === "/api/state") {
    updateControlTimeout();
    return sendJson(response, {
      connected: socket?.readyState === WebSocket.OPEN,
      price: latestPrice,
      signal: lastSignal,
      config: CONFIG,
      state,
      robotEnabled: tradingEnabled,
      positionMonitoring: !!state.position,
      heartbeatTimeoutSeconds: HEARTBEAT_TIMEOUT_MS / 1000,
    });
  }

  if (request.method === "POST" && url.pathname === "/api/start") {
    tradingEnabled = true;
    lastHeartbeat = Date.now();
    return sendJson(response, {
      ok: true,
      robotEnabled: true,
      message:
        "Robô ligado. Novas entradas permitidas enquanto o aplicativo confirmar atividade.",
    });
  }

  if (request.method === "POST" && url.pathname === "/api/stop") {
    tradingEnabled = false;
    lastHeartbeat = 0;
    return sendJson(response, {
      ok: true,
      robotEnabled: false,
      positionMonitoring: !!state.position,
      message: state.position
        ? "Novas entradas bloqueadas. Stop-loss e alvo continuam sendo monitorados pelo servidor."
        : "Robô desligado. Nenhuma posição aberta.",
    });
  }

  if (request.method === "POST" && url.pathname === "/api/heartbeat") {
    updateControlTimeout();
    if (tradingEnabled) lastHeartbeat = Date.now();
    return sendJson(response, { ok: true, robotEnabled: tradingEnabled });
  }

  if (request.method === "POST" && url.pathname === "/api/reset") {
    if (state.position) {
      return sendJson(
        response,
        {
          ok: false,
          error:
            "Existe uma posição aberta. Não é permitido zerar a conta antes de encerrá-la.",
        },
        409
      );
    }
    tradingEnabled = false;
    lastHeartbeat = 0;
    state = freshState();
    saveState();
    return sendJson(response, { ok: true, state });
  }

  if (url.pathname.startsWith("/api/")) {
    return sendJson(response, { error: "Endpoint não encontrado" }, 404);
  }

  const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
  const safePath = path
    .normalize(requestedPath)
    .replace(/^([/\\]*\.\.[/\\])+/, "");
  const fullPath = path.join(__dirname, "public", safePath);

  fs.readFile(fullPath, (error, data) => {
    if (error) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Arquivo não encontrado");
    }

    const extension = path.extname(fullPath);
    const contentType =
      extension === ".html"
        ? "text/html; charset=utf-8"
        : extension === ".css"
        ? "text/css; charset=utf-8"
        : extension === ".js"
        ? "text/javascript; charset=utf-8"
        : "application/octet-stream";

    response.writeHead(200, { "Content-Type": contentType });
    response.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Trade IA em execução na porta ${PORT}`);
  initialize();
});
