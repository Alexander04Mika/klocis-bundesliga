const BASE_URL = "https://www.kicktipp.de/klocis-bundesliga-2627/tippuebersicht";

function normalizePlayer(name) {
  const cleaned = String(name || "").trim().replace(/\s+/g, " ");
  if (cleaned === "Mika_auf_die_1." || cleaned.toLowerCase() === "mika_auf_die_1.") {
    return "Mika_auf_die_1";
  }
  return cleaned.replace(/\.+$/, "");
}

function stripTags(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseScorePair(text) {
  const m = String(text || "").match(/(\d+)\s*[:\-]\s*(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

function parseKicktippHtml(html, requestedRound) {
  const roundMatch = html.match(/Tippübersicht\s*•\s*(\d+)\.\s*Spieltag/i);
  const activeRound = Number(requestedRound || (roundMatch ? roundMatch[1] : 14)) || 14;

  // Zápasy kola
  const matches = [];
  const tableMatches = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)];

  let matchTableHtml = "";
  let tipTableHtml = "";

  for (const tm of tableMatches) {
    const chunk = tm[1];
    if (/Heim/i.test(chunk) && /Gast/i.test(chunk) && /Ergebnis/i.test(chunk) && !matchTableHtml) {
      matchTableHtml = chunk;
    }
    if (/>Pos</i.test(chunk) && />Name</i.test(chunk)) {
      tipTableHtml = chunk;
    }
  }

  if (matchTableHtml) {
    const rows = [...matchTableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    rows.forEach((r, idx) => {
      const cells = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => stripTags(c[1]));
      if (cells.length >= 4 && /\d+\s*:\s*\d+/.test(cells[cells.length - 1] || cells[3] || "")) {
        const home = cells[1] || "";
        const away = cells[2] || "";
        const score = parseScorePair(cells[3] || cells[cells.length - 1]);
        if (home && away) {
          matches.push({
            key: `st${String(activeRound).padStart(2, "0")}_m${String(idx + 1).padStart(2, "0")}`,
            round: activeRound,
            home,
            away,
            homeGoals: score ? score[0] : null,
            awayGoals: score ? score[1] : null
          });
        }
      }
    });
  }

  const players = [];
  if (tipTableHtml) {
    const rows = [...tipTableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    for (const r of rows) {
      const rawCells = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)];
      const cells = rawCells.map(c => stripTags(c[1]));
      if (cells.length < 5) continue;
      if (!/^\d+\.?$/.test(cells[0])) continue;

      const rank = Number(cells[0].replace(".", ""));
      const name = normalizePlayer(cells[2]);
      if (!name) continue;

      const matchCount = matches.length;
      const tipStart = 3;
      const tipEnd = Math.min(cells.length - 3, tipStart + matchCount);
      const tips = {};

      for (let i = tipStart; i < tipEnd; i++) {
        const mKey = matches[i - tipStart]?.key;
        if (!mKey) continue;
        const rawCell = rawCells[i]?.[1] || "";
        const pair = parseScorePair(cells[i]);
        const ptsMatch = (cells[i] || "").match(/(\d+)\s*P\b/) || rawCell.match(/(\d+)(?:<\/span>)?\s*$/);
        tips[mKey] = pair ? { home: pair[0], away: pair[1], pts: ptsMatch ? Number(ptsMatch[1]) : null } : null;
      }

      const tail = cells.slice(-4);
      const roundPoints = Number((tail[0] || "0").replace(",", ".")) || 0;
      const bonus = Number((tail[1] || "0").replace(",", ".")) || 0;
      const totalPoints = Number((tail[tail.length - 1] || "0").replace(",", ".")) || 0;

      players.push({
        rank,
        name,
        roundPoints,
        bonus,
        totalPoints,
        tips
      });
    }
  }

  // Seznam dostupných kol 1..34
  const availableRounds = [...new Set(
    [...html.matchAll(/(\d+)\.\s*Spieltag/gi)].map(m => Number(m[1])).filter(n => n >= 1 && n <= 34)
  )].sort((a, b) => a - b);

  return {
    sourceUrl: requestedRound ? `${BASE_URL}/${requestedRound}` : BASE_URL,
    round: activeRound,
    availableRounds: availableRounds.length ? availableRounds : Array.from({ length: 34 }, (_, i) => i + 1),
    matches,
    players,
    fetchedAt: new Date().toISOString()
  };
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const roundParam = url.searchParams.get("round");
  const roundNum = roundParam && /^\d+$/.test(roundParam) ? Number(roundParam) : null;

  const cache = caches.default;
  const cacheKey = new Request(
    roundNum ? `${url.origin}/api/kicktipp?round=${roundNum}` : `${url.origin}/api/kicktipp`,
    { method: "GET" }
  );

  const cached = await cache.match(cacheKey);
  if (cached) {
    return cached;
  }

  const targetUrl = roundNum ? `${BASE_URL}/${roundNum}` : BASE_URL;

  try {
    const resp = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; KlocisBundesligaBot/1.0)",
        "Accept-Language": "de-DE,de;q=0.9,en;q=0.8"
      }
    });

    if (!resp.ok) {
      return new Response(JSON.stringify({ error: `Kicktipp HTTP ${resp.status}` }), {
        status: 502,
        headers: { "Content-Type": "application/json; charset=utf-8" }
      });
    }

    const html = await resp.text();
    const parsed = parseKicktippHtml(html, roundNum);

    const response = new Response(JSON.stringify(parsed), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=90, s-maxage=90"
      }
    });

    context.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || "Fetch error" }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" }
    });
  }
}
