// Draws a share card (1200x630 PNG) for a scan, in the browser.
const COLORS = {
  avoid: "#ea6a55", risky: "#e8c14e", clear: "#72c48e", organic: "#72c48e", unknown: "#8d9aa5",
};
const WORD = {
  avoid: "Avoid", risky: "Risky", clear: "No obvious red flags",
  organic: "Looks organic", unknown: "Not enough data yet",
};

const loadLogo = () => new Promise((resolve) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => resolve(null);
  img.src = "assets/logo.png";
});

function wrap(ctx, text, max) {
  const words = text.split(" ");
  const lines = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (ctx.measureText(next).width > max && line) { lines.push(line); line = w; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

export async function drawCard(res) {
  const W = 1200, H = 630;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const accent = COLORS[res.verdict] || COLORS.unknown;
  const body = '"Atkinson Hyperlegible", system-ui, sans-serif';
  const display = '"Bricolage Grotesque", system-ui, sans-serif';

  ctx.fillStyle = "#19212a";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(238,230,215,.06)";
  ctx.lineWidth = 1;
  for (let x = 0; x < W; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = 0; y < H; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 10, H);

  const logo = await loadLogo();
  if (logo) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(72, 54, 64, 64, 14);
    ctx.clip();
    ctx.drawImage(logo, 72, 54, 64, 64);
    ctx.restore();
  }
  ctx.fillStyle = "#eee6d7";
  ctx.font = `800 40px ${display}`;
  ctx.fillText("Lynx", logo ? 152 : 72, 100);
  ctx.fillStyle = "#9aa6b0";
  ctx.font = `400 26px ${body}`;
  const CHAIN = { solana: "Solana", bsc: "BNB Chain", base: "Base", robinhood: "Robinhood Chain" };
  ctx.fillText(`${CHAIN[res.chain] || res.chain} rug scanner`, logo ? 152 : 72, 134);

  const label = res.symbol ? `$${res.symbol}` : `${res.mint.slice(0, 4)}…${res.mint.slice(-4)}`;
  ctx.fillStyle = "#9aa6b0";
  ctx.font = `400 30px ${body}`;
  ctx.fillText(label + (res.name ? `, ${res.name}` : ""), 72, 230);

  ctx.fillStyle = accent;
  ctx.font = `800 92px ${display}`;
  const word = WORD[res.verdict] || res.verdict;
  ctx.fillText(word.length > 16 ? word.replace(" ", "\n") : word, 72, 320);

  ctx.fillStyle = "#eee6d7";
  ctx.font = `400 30px ${body}`;
  if (res.verdict !== "unknown") {
    ctx.fillText(`Risk ${res.score}/100` +
      (res.organic?.known ? `   ·   ${res.organic.passed}/${res.organic.known} organic signs` : ""), 72, 372);
  }

  ctx.font = `700 30px ${body}`;
  let y = 440;
  for (const b of res.banners.slice(0, 3)) {
    ctx.fillStyle = b.severity === "critical" ? COLORS.avoid : b.severity === "high" ? "#e98b45" : COLORS.risky;
    ctx.fillRect(72, y - 24, 6, 30);
    ctx.fillStyle = "#eee6d7";
    const lines = wrap(ctx, b.title, W - 220);
    ctx.fillText(lines[0], 94, y);
    y += 52;
  }
  if (!res.banners.length) {
    ctx.fillStyle = "#9aa6b0";
    ctx.fillText("No warnings triggered.", 72, y);
  }

  ctx.fillStyle = "#9aa6b0";
  ctx.font = `400 24px ${body}`;
  ctx.fillText("Risk signals only, not financial advice.", 72, H - 48);

  return canvas;
}

export async function downloadCard(res) {
  const canvas = await drawCard(res);
  const url = canvas.toDataURL("image/png");
  const a = document.createElement("a");
  a.href = url;
  a.download = `lynx-${res.symbol || res.mint.slice(0, 6)}.png`;
  a.click();
}
