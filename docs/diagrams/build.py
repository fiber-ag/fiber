"""Generates the diagram HTML files for docs/how-it-works.md.

Run: python3 docs/diagrams/build.py
Then export each to SVG with the diagram-design skill's scripts/export_svg.py.
"""
from pathlib import Path

PAPER, INK, MUTED, SOFT, ACCENT, LINK = "#f5f5f5", "#2d3142", "#4f5d75", "#5a6580", "#bf4520", "#2e5aa8"
ACCENT_TINT = "rgba(191,69,32,0.08)"
SANS = "'Geist', system-ui, sans-serif"
MONO = "'Geist Mono', ui-monospace, monospace"
SERIF = "'Instrument Serif', serif"
FONTS = "https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500;600&display=swap"

TREAT = {
    "focal": (ACCENT_TINT, ACCENT, ""),
    "backend": ("#ffffff", INK, ""),
    "store": ("rgba(45,49,66,0.05)", MUTED, ""),
    "external": ("rgba(45,49,66,0.03)", "rgba(45,49,66,0.30)", ""),
    "planned": ("#ffffff", MUTED, ' stroke-dasharray="4,3"'),
}
TAG_STROKE = {"focal": ACCENT, "backend": INK, "store": MUTED, "external": INK, "planned": MUTED}
MARK = {MUTED: "arrow", ACCENT: "arrow-accent", LINK: "arrow-link"}


def node(x, y, w, h, kind, tag, name, sub):
    fill, stroke, dash = TREAT[kind]
    cx = x + w / 2
    tw = max(28, len(tag) * 5 + 10)
    ts = TAG_STROKE[kind]
    return f"""
  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{PAPER}"/>
  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="{fill}" stroke="{stroke}" stroke-width="1"{dash}/>
  <rect x="{x + 8}" y="{y + 6}" width="{tw}" height="12" rx="2" fill="none" stroke="{ts}" stroke-opacity="0.4" stroke-width="0.8"/>
  <text x="{x + 8 + tw / 2}" y="{y + 15}" fill="{ts}" fill-opacity="0.8" font-size="7" font-family="{MONO}" text-anchor="middle" letter-spacing="0.08em">{tag}</text>
  <text x="{cx}" y="{y + h / 2 + 6}" fill="{INK}" font-size="12" font-weight="600" font-family="{SANS}" text-anchor="middle">{name}</text>
  <text x="{cx}" y="{y + h / 2 + 20}" fill="{MUTED}" font-size="9" font-family="{MONO}" text-anchor="middle">{sub}</text>"""


def oval(x, y, w, h, name, sub=None, stroke=INK):
    cx = x + w / 2
    out = f"""
  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{h / 2}" fill="{PAPER}"/>
  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{h / 2}" fill="#ffffff" stroke="{stroke}" stroke-width="1"/>"""
    if sub:
        out += f"""
  <text x="{cx}" y="{y + h / 2 - 1}" fill="{INK}" font-size="12" font-weight="600" font-family="{SANS}" text-anchor="middle">{name}</text>
  <text x="{cx}" y="{y + h / 2 + 13}" fill="{MUTED}" font-size="9" font-family="{MONO}" text-anchor="middle">{sub}</text>"""
    else:
        out += f"""
  <text x="{cx}" y="{y + h / 2 + 4}" fill="{INK}" font-size="12" font-weight="600" font-family="{SANS}" text-anchor="middle">{name}</text>"""
    return out


def diamond(cx, cy, hw, hh, name, sub, focal=False):
    fill, stroke = (ACCENT_TINT, ACCENT) if focal else ("#ffffff", INK)
    pts = f"{cx},{cy - hh} {cx + hw},{cy} {cx},{cy + hh} {cx - hw},{cy}"
    return f"""
  <polygon points="{pts}" fill="{PAPER}"/>
  <polygon points="{pts}" fill="{fill}" stroke="{stroke}" stroke-width="1"/>
  <text x="{cx}" y="{cy}" fill="{INK}" font-size="12" font-weight="600" font-family="{SANS}" text-anchor="middle">{name}</text>
  <text x="{cx}" y="{cy + 14}" fill="{MUTED}" font-size="9" font-family="{MONO}" text-anchor="middle">{sub}</text>"""


def arrow(d, color=MUTED, dashed=False):
    dash = ' stroke-dasharray="5,4"' if dashed else ""
    return f'\n  <path d="{d}" fill="none" stroke="{color}" stroke-width="1.2"{dash} marker-end="url(#{MARK[color]})"/>'


def label(cx, y_mask, text, anchor="middle"):
    """y_mask is the mask's top edge; the mask is 12px tall."""
    w = round(len(text) * 8 * 0.62 + 8)
    x = cx - w / 2 if anchor == "middle" else cx
    tx = x + w / 2
    return f"""
  <rect x="{x}" y="{y_mask}" width="{w}" height="12" rx="2" fill="{PAPER}"/>
  <text x="{tx}" y="{y_mask + 9}" fill="{SOFT}" font-size="8" font-family="{MONO}" text-anchor="middle" letter-spacing="0.06em">{text}</text>"""


def zone(x, y, w, h, text):
    lw = round(len(text) * 7 * 0.62 + 12)
    return f"""
  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="8" fill="rgba(45,49,66,0.02)" stroke="rgba(45,49,66,0.10)" stroke-width="0.8"/>
  <rect x="{x + 12}" y="{y + 4}" width="{lw}" height="12" rx="2" fill="{PAPER}"/>
  <text x="{x + 12 + lw / 2}" y="{y + 13}" fill="{SOFT}" font-size="7" font-family="{MONO}" text-anchor="middle" letter-spacing="0.14em">{text}</text>"""


def legend(y, width, items):
    out = f"""
  <line x1="32" y1="{y - 8}" x2="{width - 32}" y2="{y - 8}" stroke="rgba(45,49,66,0.10)" stroke-width="0.8"/>
  <text x="32" y="{y + 12}" fill="{MUTED}" font-size="8" font-family="{MONO}" letter-spacing="0.14em">LEGEND</text>"""
    x = 112
    for kind, text in items:
        if kind.startswith("line:"):
            color = kind.split(":")[1]
            out += f'\n  <line x1="{x}" y1="{y + 9}" x2="{x + 24}" y2="{y + 9}" stroke="{color}" stroke-width="1.2" marker-end="url(#{MARK[color]})"/>'
        elif kind == "diamond":
            out += f'\n  <polygon points="{x + 12},{y + 2} {x + 22},{y + 9} {x + 12},{y + 16} {x + 2},{y + 9}" fill="#ffffff" stroke="{INK}" stroke-width="1"/>'
        elif kind == "oval":
            out += f'\n  <rect x="{x}" y="{y + 3}" width="24" height="12" rx="6" fill="#ffffff" stroke="{INK}" stroke-width="1"/>'
        else:
            fill, stroke, dash = TREAT[kind]
            out += f'\n  <rect x="{x}" y="{y + 3}" width="24" height="12" rx="3" fill="{fill}" stroke="{stroke}" stroke-width="1"{dash}/>'
        out += f'\n  <text x="{x + 32}" y="{y + 12}" fill="{INK}" font-size="9" font-family="{MONO}">{text}</text>'
        x += 40 + round(len(text) * 9 * 0.62) + 24
    return out


def page(slug, eyebrow, h1, title, desc, w, h, body):
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{title}</title>
  <link href="{FONTS}" rel="stylesheet">
  <style>
    *, *::before, *::after {{ box-sizing: border-box; margin: 0; padding: 0; }}
    body {{ font-family: {SANS}; background: {PAPER}; color: {INK}; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 3rem 1rem; }}
    .frame {{ max-width: 1200px; width: 100%; }}
    .diagram-container {{ width: 100%; overflow-x: auto; }}
    .eyebrow {{ font-family: {MONO}; font-size: 0.66rem; font-weight: 500; letter-spacing: 0.18em; text-transform: uppercase; color: {MUTED}; margin-bottom: 0.5rem; }}
    h1 {{ font-family: {SERIF}; font-size: clamp(1.5rem, 2.4vw + 0.75rem, 2rem); font-weight: 400; letter-spacing: -0.02em; line-height: 1.15; margin-bottom: 1.5rem; }}
    svg {{ width: 100%; min-width: {w}px; display: block; }}
    @media print {{ .diagram-container {{ overflow-x: visible; }} svg {{ min-width: 0; }} }}
  </style>
</head>
<body>
  <div class="frame">
    <p class="eyebrow">{eyebrow} · Fiber</p>
    <h1>{h1}</h1>
    <div class="diagram-container">
<svg viewBox="0 0 {w} {h}" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="{slug}-title {slug}-desc">
  <title id="{slug}-title">{title}</title>
  <desc id="{slug}-desc">{desc}</desc>
  <defs>
    <marker id="arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{MUTED}"/></marker>
    <marker id="arrow-accent" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{ACCENT}"/></marker>
    <marker id="arrow-link" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="{LINK}"/></marker>
  </defs>
  <rect width="100%" height="100%" fill="{PAPER}"/>{body}
</svg>
    </div>
  </div>
</body>
</html>
"""


def overview():
    b = ""
    # Arrows first. Postgres top ports x=548 (web) and x=600 (extract); poll left ports y=240 and y=264.
    b += arrow("M200,180 H232 Q240,180 240,188 V232 Q240,240 248,240 H280") + label(204, 160, "PUSH", anchor="start")
    b += arrow("M200,324 H248 Q256,324 256,316 V272 Q256,264 264,264 H280")
    b += arrow("M356,448 V280", LINK) + label(364, 356, "NEWS, TREASURY", anchor="start")
    b += arrow("M432,252 H496") + label(464, 232, "ITEMS")
    b += arrow("M828,88 V144", LINK) + label(836, 110, "CLAIMS", anchor="start")
    b += arrow("M744,172 H608 Q600,172 600,180 V224") + label(680, 152, "SIGNALS")
    b += arrow("M648,476 H820 Q828,476 828,468 V376", LINK) + label(704, 456, "PRICES")
    b += arrow("M744,348 H608 Q600,348 600,340 V280") + label(680, 328, "MOVES")
    b += arrow("M548,224 V120") + label(556, 166, "READS", anchor="start")
    # Nodes.
    b += node(32, 152, 168, 56, "backend", "GPU", "Speech service", "yt-dlp · whisper")
    b += node(32, 296, 168, 56, "external", "EXT", "RSS and Atom feeds", "news · central banks")
    b += node(280, 224, 152, 56, "backend", "LOOP", "fiber poll", "every 60 s")
    b += node(280, 448, 368, 56, "external", "API", "CoinGecko API", "news · treasury · prices · pools")
    b += node(496, 224, 152, 56, "focal", "DB", "Postgres", "the only shared state")
    b += node(496, 64, 152, 56, "backend", "WEB", "Web app", "Next.js · :3100")
    b += node(744, 32, 168, 56, "external", "API", "Claude", "Sonnet · Haiku")
    b += node(744, 144, 168, 56, "backend", "LOOP", "fiber extract", "every 30 s")
    b += node(744, 320, 168, 56, "backend", "LOOP", "fiber moves", "--watch · every 5 min")
    b += legend(548, 960, [("focal", "shared store"), ("backend", "process"), ("external", "external"),
                           ("line:" + MUTED, "data written"), ("line:" + LINK, "API response")])
    return page("system-overview", "Architecture", "Fiber at a glance",
                "Fiber system overview",
                "Three loops (poll, extract, moves) feed one Postgres database from feeds, a speech service, Claude and the CoinGecko API, and the web app reads it.",
                960, 580, b)


def claim_outcomes():
    cx = 392
    b = ""
    b += arrow(f"M{cx},64 V100")
    b += arrow(f"M{cx + 96},140 H608") + label(548, 120, "YES")
    b += arrow(f"M{cx},180 V216") + label(cx + 8, 192, "NO", anchor="start")
    b += arrow(f"M{cx},272 V300")
    b += arrow(f"M{cx + 96},340 H608") + label(548, 320, "NO")
    b += arrow(f"M{cx},380 V416") + label(cx + 8, 392, "YES", anchor="start")
    b += arrow(f"M{cx + 96},456 H608") + label(548, 436, "YES")
    b += arrow(f"M{cx},496 V544") + label(cx + 8, 514, "NO", anchor="start")
    b += oval(cx - 96, 24, 192, 40, "Item triaged in")
    b += diamond(cx, 140, 96, 40, "Screened out?", "dedup · gate")
    b += oval(608, 116, 184, 48, "Skipped", "story_of or gate row")
    b += node(cx - 88, 216, 176, 56, "backend", "LLM", "Extract claims", "Sonnet · prompt v5")
    b += diamond(cx, 340, 96, 40, "Quote in source?", "isGrounded", focal=True)
    b += oval(608, 316, 184, 48, "Unverified", "stored, hidden")
    b += diamond(cx, 456, 96, 40, "Restates known?", "last 7 days")
    b += oval(608, 432, 184, 48, "Duplicate", "stored, hidden")
    b += node(cx - 96, 544, 192, 56, "backend", "LLM", "Store ok, classify", "Haiku · signal_markets")
    b += legend(648, 960, [("oval", "start or end"), ("backend", "step"), ("diamond", "decision"),
                           ("focal", "the grounding gate")])
    return page("claim-outcomes", "Flowchart", "What happens to an item in fiber extract",
                "Extraction outcomes for one item",
                "An item is skipped if dedup or the gate screens it out; otherwise Sonnet extracts claims, and each claim is stored as unverified, duplicate, or ok, and ok claims are classified.",
                960, 680, b)


def live_path():
    b = ""
    b += zone(192, 64, 672, 112, "GPU HOST · speech/")
    b += zone(192, 272, 672, 112, "FIBER HOST · src/ and web/")
    b += arrow("M152,124 H216") + label(184, 104, "HLS")
    b += arrow("M368,124 H432") + label(400, 104, "PCM")
    b += arrow("M608,124 H688") + label(648, 104, "SEGMENTS")
    b += arrow("M764,152 V304", LINK) + label(772, 216, "POST /speech/sync", anchor="start")
    b += arrow("M688,332 H608", ACCENT) + label(648, 312, "WINDOWS")
    b += arrow("M432,332 H368") + label(400, 312, "READS")
    b += arrow("M216,332 H152") + label(184, 312, "SSE")
    b += node(32, 96, 120, 56, "external", "EXT", "YouTube live", "watch · /live")
    b += node(216, 96, 152, 56, "backend", "PROC", "Capture", "yt-dlp · ffmpeg")
    b += node(432, 96, 176, 56, "backend", "PROC", "Transcribe", "whisper · pyannote")
    b += node(688, 96, 152, 56, "store", "DB", "SQLite", "segments · gapless seq")
    b += node(688, 304, 152, 56, "focal", "LOOP", "fiber", "serve · window · 60 s")
    b += node(432, 304, 176, 56, "store", "DB", "Postgres", "stream_segments · items")
    b += node(216, 304, 152, 56, "backend", "WEB", "Web app", "Next.js · :3100")
    b += node(32, 304, 120, 56, "external", "EXT", "Browser", "LiveHero · feed")
    b += legend(432, 960, [("focal", "windowing"), ("backend", "process"), ("store", "store"),
                           ("external", "external"), ("line:" + LINK, "HTTP across hosts")])
    return page("live-path", "Architecture", "How a live broadcast reaches the feed",
                "Live broadcast path",
                "The GPU host captures and transcribes a YouTube broadcast into SQLite and pushes segments past the acked sequence number to fiber speech serve; fiber poll cuts 90-second windows in Postgres, and the web app serves them to the browser.",
                960, 464, b)


def callout(x, y, lines):
    return "".join(
        f'\n  <text x="{x}" y="{y + 16 * i}" fill="{MUTED}" font-size="13" font-style="italic" font-family="{SERIF}">{t}</text>'
        for i, t in enumerate(lines))


def agent_pipeline():
    b = ""
    b += arrow("M152,220 H200")
    b += arrow("M336,206 H344 Q352,206 352,198 V132 Q352,124 360,124 H416")
    b += arrow("M336,220 H416", dashed=True) + label(388, 200, "ROUTED")
    b += arrow("M336,234 H344 Q352,234 352,242 V308 Q352,316 360,316 H416", dashed=True)
    b += arrow("M584,124 H632 Q640,124 640,132 V198 Q640,206 648,206 H656")
    b += arrow("M584,220 H656", dashed=True) + label(604, 200, "DRAFTS")
    b += arrow("M584,316 H632 Q640,316 640,308 V242 Q640,234 648,234 H656", dashed=True)
    b += arrow("M800,220 H856", ACCENT) + label(828, 200, "FILED")
    b += arrow("M900,248 V452 Q900,460 892,460 H800") + label(908, 334, "DUE", anchor="start")
    b += arrow("M800,444 H868 Q876,444 876,436 V248") + label(844, 334, "VERDICTS")
    b += arrow("M568,460 H656", LINK) + label(612, 440, "PRICES")
    b += node(32, 192, 120, 56, "external", "EXT", "Sources", "feeds · streams")
    b += node(200, 192, 136, 56, "backend", "LOOP", "Poll, triage", "items · entities")
    b += node(416, 96, 168, 56, "backend", "AGENT", "Crypto desk", "desk:crypto")
    b += node(416, 192, 168, 56, "planned", "AGENT", "Macro desk", "desk:macro")
    b += node(416, 288, 168, 56, "planned", "AGENT", "Tech desk", "desk:tech")
    b += node(656, 192, 144, 56, "focal", "CODE", "checkDraft", "grounded · known")
    b += node(856, 192, 152, 56, "focal", "DB", "claims", "+ claim_resolutions")
    b += node(656, 432, 144, 56, "planned", "AGENT", "Resolver", "price in code")
    b += node(400, 432, 168, 56, "external", "API", "CoinGecko", "market_chart")
    b += callout(32, 104, ["A desk is a row in DESKS:", "its beat, the entities it owns,", "the targets it may name."])
    b += callout(672, 140, ["A draft that fails is dropped,", "never repaired."])
    b += legend(528, 1040, [("focal", "boundary, store"), ("backend", "built"), ("planned", "planned"),
                            ("external", "external"), ("line:" + LINK, "API response")])
    return page("agent-pipeline", "Data flow", "Desks of agents file claims; a resolver checks them",
                "Fiber agent pipeline",
                "Triaged items route to every desk agent that owns one of their entities; each desk's drafts pass a code check into the claims table, and a resolver agent later writes verdicts for claims whose target time has passed.",
                1040, 580, b)


out = Path(__file__).parent
for name, fn in [("system-overview", overview), ("claim-outcomes", claim_outcomes), ("live-path", live_path), ("agent-pipeline", agent_pipeline)]:
    (out / f"{name}.html").write_text(fn())
    print(f"wrote {name}.html")
