#!/usr/bin/env python3
"""Render 1920x1080 Avoid City Tournament S1 bracket PNG from JSON state."""

from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageOps

CANVAS_W = 1920
CANVAS_H = 1080

# Fallback plain two-tone green theme constants
BG_LEFT = (119, 171, 63)      # #77AB3F
BG_RIGHT = (82, 128, 55)      # #528037
PITCH_LINE = (245, 248, 240)  # #F5F8F0

INITIAL_PALETTE = [
    (46, 125, 50),
    (21, 101, 192),
    (198, 40, 40),
    (106, 27, 154),
    (239, 108, 0),
    (0, 131, 143),
    (78, 52, 46),
    (55, 71, 79),
]

THEME_PLAIN: dict[str, Any] = {
    "dark": False,
    "line": (236, 243, 227),
    "card_bg": (245, 248, 240),
    "card_border": (206, 221, 189),
    "card_shadow": (48, 79, 30),
    "header_bar": None,
    "header_fg": (95, 118, 79),
    "row_bg": (255, 255, 255),
    "row_border": (220, 230, 209),
    "row_win_bg": (255, 247, 214),
    "row_win_border": (217, 155, 0),
    "row_lose_bg": (226, 231, 220),
    "row_lose_border": (197, 206, 187),
    "text_primary": (34, 60, 22),
    "text_muted": (95, 118, 79),
    "text_dim": (122, 136, 113),
    "text_footer": (255, 255, 255),
    "text_footer_sub": (234, 244, 222),
    "score_bg": (235, 240, 230),
    "score_fg": (34, 60, 22),
    "score_win_bg": (254, 240, 184),
    "score_win_fg": (138, 90, 0),
    "badge_host_bg": (230, 242, 216),
    "badge_host_fg": (55, 97, 32),
    "badge_bye_bg": (219, 241, 206),
    "badge_bye_fg": (41, 94, 27),
    "badge_wo_bg": (253, 232, 224),
    "badge_wo_fg": (176, 52, 24),
    "badge_lolos_bg": (214, 242, 214),
    "badge_lolos_fg": (24, 108, 45),
    "badge_gold_bg": (254, 240, 184),
    "badge_gold_fg": (138, 90, 0),
    "ring_default": (188, 203, 174),
    "ring_lose": (180, 190, 172),
    "placeholder_dot_fill": (235, 240, 229),
    "placeholder_dot_border": (198, 210, 185),
    "rank_bg": (231, 240, 222),
    "rank_fg": (34, 60, 22),
    "rank_lose_bg": (214, 220, 208),
    "champ_bg": (255, 243, 196),
    "champ_fg": (138, 90, 0),
    "phase_bg": (65, 103, 41),
    "phase_border": (228, 238, 214),
}

THEME_DARK_GOLD: dict[str, Any] = {
    "dark": True,
    "line": (212, 184, 106),
    "card_bg": (14, 34, 36),
    "card_border": (194, 155, 58),
    "card_shadow": (5, 12, 12),
    "header_bar": (220, 178, 72),
    "header_bar_top": (242, 204, 102),
    "header_bar_final": (245, 205, 86),
    "header_fg": (18, 26, 22),
    "row_bg": (19, 46, 48),
    "row_border": (58, 98, 96),
    "row_win_bg": (50, 44, 18),
    "row_win_border": (242, 196, 56),
    "row_lose_bg": (13, 27, 29),
    "row_lose_border": (38, 62, 62),
    "text_primary": (246, 250, 248),
    "text_muted": (192, 212, 204),
    "text_dim": (128, 150, 146),
    "text_footer": (248, 228, 162),
    "text_footer_sub": (226, 238, 230),
    "score_bg": (28, 62, 65),
    "score_fg": (246, 250, 248),
    "score_win_bg": (240, 194, 54),
    "score_win_fg": (20, 24, 16),
    "badge_host_bg": (28, 84, 68),
    "badge_host_fg": (176, 245, 212),
    "badge_bye_bg": (32, 92, 66),
    "badge_bye_fg": (188, 248, 206),
    "badge_wo_bg": (126, 36, 28),
    "badge_wo_fg": (255, 216, 206),
    "badge_lolos_bg": (28, 104, 62),
    "badge_lolos_fg": (206, 252, 218),
    "badge_gold_bg": (240, 194, 54),
    "badge_gold_fg": (22, 24, 14),
    "ring_default": (148, 182, 170),
    "ring_lose": (70, 92, 88),
    "placeholder_dot_fill": (24, 54, 56),
    "placeholder_dot_border": (66, 108, 102),
    "rank_bg": (30, 68, 70),
    "rank_fg": (242, 246, 244),
    "rank_lose_bg": (20, 40, 42),
    "champ_bg": (26, 46, 34),
    "champ_fg": (250, 216, 102),
    "phase_bg": (16, 40, 42),
    "phase_border": (212, 174, 72),
}

ROOT = Path(__file__).resolve().parent.parent
FONTS_DIR = ROOT / "tournament-ops" / "fonts"
DEFAULT_BG_PATH = ROOT / "tournament-ops" / "assets" / "bracket-background-gemini-v1.jpeg"


def load_custom_background(data: dict[str, Any]) -> Image.Image | None:
    """Load the static stadium background; returns None to trigger plain-green fallback."""
    explicit = data.get("background_path")
    candidates: list[Path] = []
    if explicit is None and "background_path" in data:
        return None
    if isinstance(explicit, str) and explicit.strip():
        p = Path(explicit.strip())
        if not p.exists():
            sys.stderr.write(f"[AvoidCityBracket] Explicit background not found ({p}), falling back to plain green.\n")
            return None
        candidates.append(p)
    else:
        env_bg = os.environ.get("AVOID_CITY_BRACKET_BG_PATH", "").strip()
        if env_bg:
            p = Path(env_bg)
            if not p.exists():
                sys.stderr.write(f"[AvoidCityBracket] Env background not found ({p}), falling back to plain green.\n")
                return None
            candidates.append(p)
        else:
            candidates.append(DEFAULT_BG_PATH)

    for bg_path in candidates:
        if not bg_path.exists():
            continue
        try:
            with Image.open(bg_path) as loaded:
                rgb = loaded.convert("RGB")
                if rgb.size != (CANVAS_W, CANVAS_H):
                    rgb = rgb.resize((CANVAS_W, CANVAS_H), Image.Resampling.LANCZOS)
                return rgb.copy()
        except Exception as exc:
            sys.stderr.write(f"[AvoidCityBracket] Failed to load background {bg_path}: {exc}; falling back to plain green.\n")
            return None
    return None


def load_font(filename: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        FONTS_DIR / filename,
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("C:/Windows/Fonts/segoeuib.ttf"),
    ]
    for path in candidates:
        if path.exists():
            try:
                return ImageFont.truetype(str(path), size)
            except Exception:
                continue
    return ImageFont.load_default()


class FontCache:
    def __init__(self) -> None:
        self._cache: dict[tuple[str, int], ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}

    def get(self, name: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        key = (name, size)
        if key not in self._cache:
            self._cache[key] = load_font(name, size)
        return self._cache[key]


FONTS = FontCache()


def team_initials(name: str) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch.isspace() else " " for ch in name.upper())
    words = [w for w in cleaned.split() if w not in {"THE", "TIM", "TEAM", "X"}]
    if not words:
        words = cleaned.split()
    if len(words) >= 3:
        return "".join(w[0] for w in words[:3])
    if len(words) == 2:
        return (words[0][:1] + words[1][:2])[:3]
    if len(words) == 1:
        return words[0][:3]
    return "AC"


def fallback_color(name: str) -> tuple[int, int, int]:
    total = sum(ord(ch) for ch in name)
    return INITIAL_PALETTE[total % len(INITIAL_PALETTE)]


def make_circle_logo(
    logo_path: str | None,
    team_name: str,
    size: int,
    dimmed: bool = False,
    border_color: tuple[int, int, int] = (200, 214, 184),
) -> Image.Image:
    """Create a circular anti-aliased RGBA logo or initials badge."""
    aa = 2
    hi = size * aa
    canvas = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    fill_img: Image.Image | None = None

    if logo_path and os.path.exists(logo_path):
        try:
            with Image.open(logo_path) as src:
                rgba = src.convert("RGBA")
                bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
                bg.paste(rgba, (0, 0), rgba)
                fitted = ImageOps.fit(
                    bg.convert("RGB"),
                    (hi, hi),
                    method=Image.Resampling.LANCZOS,
                    centering=(0.5, 0.5),
                ).convert("RGBA")
                fill_img = fitted
        except Exception:
            fill_img = None

    if fill_img is None:
        fill_img = Image.new("RGBA", (hi, hi), (*fallback_color(team_name), 255))
        d = ImageDraw.Draw(fill_img)
        initials = team_initials(team_name)
        fnt = FONTS.get("segoeuib.ttf", max(10, int(hi * 0.36)))
        bbox = d.textbbox((0, 0), initials, font=fnt)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        d.text(((hi - tw) / 2 - bbox[0], (hi - th) / 2 - bbox[1]), initials, fill=(255, 255, 255, 255), font=fnt)

    if dimmed:
        r, g, b, _ = fill_img.split()
        gray = fill_img.convert("L")
        muted = Image.merge("RGB", (gray, gray, gray)).convert("RGBA")
        fill_img = Image.blend(fill_img, muted, 0.65)
        dark_overlay = Image.new("RGBA", (hi, hi), (14, 24, 24, 95))
        fill_img = Image.alpha_composite(fill_img, dark_overlay)

    mask = Image.new("L", (hi, hi), 0)
    md = ImageDraw.Draw(mask)
    md.ellipse((2, 2, hi - 3, hi - 3), fill=255)
    canvas.paste(fill_img, (0, 0), mask)

    ring_draw = ImageDraw.Draw(canvas)
    ring_draw.ellipse((1, 1, hi - 2, hi - 2), outline=(*border_color, 255), width=max(2, aa + 1))

    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def paste_rgba(base: Image.Image, overlay: Image.Image, x: int, y: int) -> None:
    base.paste(overlay, (x, y), overlay)


def draw_rounded_rect_with_shadow(
    img: Image.Image,
    box: tuple[int, int, int, int],
    radius: int,
    fill: tuple[int, int, int],
    outline: tuple[int, int, int],
    outline_w: int = 2,
    shadow_color: tuple[int, int, int] = (48, 79, 30),
    shadow_offset: int = 4,
    alpha_fill: int | None = None,
) -> None:
    x1, y1, x2, y2 = box
    draw = ImageDraw.Draw(img)
    if shadow_offset > 0:
        draw.rounded_rectangle(
            (x1 + 2, y1 + shadow_offset, x2 + 2, y2 + shadow_offset),
            radius=radius,
            fill=shadow_color,
        )
    if alpha_fill is not None and alpha_fill < 255:
        ov = Image.new("RGBA", (x2 - x1 + 4, y2 - y1 + 4), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        od.rounded_rectangle((0, 0, x2 - x1, y2 - y1), radius=radius, fill=(*fill, alpha_fill), outline=(*outline, 255), width=outline_w)
        base_rgba = img.convert("RGBA")
        base_rgba.paste(ov, (x1, y1), ov)
        img.paste(base_rgba.convert("RGB"))
    else:
        draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=outline_w)


def draw_checkmark(draw: ImageDraw.ImageDraw, cx: int, cy: int, radius: int, bg: tuple[int, int, int], tick_fg: tuple[int, int, int] = (255, 255, 255)) -> None:
    draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=bg)
    pts = [
        (cx - radius * 0.45, cy + radius * 0.02),
        (cx - radius * 0.12, cy + radius * 0.36),
        (cx + radius * 0.48, cy - radius * 0.34),
    ]
    draw.line(pts, fill=tick_fg, width=max(2, radius // 3), joint="curve")


def draw_trophy_icon(draw: ImageDraw.ImageDraw, cx: int, cy: int, size: int) -> None:
    gold = (242, 196, 56)
    dark_gold = (168, 114, 12)
    s = size / 24.0
    draw.polygon(
        [
            (cx - 7 * s, cy - 8 * s),
            (cx + 7 * s, cy - 8 * s),
            (cx + 5 * s, cy + 2 * s),
            (cx - 5 * s, cy + 2 * s),
        ],
        fill=gold,
        outline=dark_gold,
    )
    draw.arc((cx - 11 * s, cy - 7 * s, cx - 5 * s, cy), start=90, end=270, fill=gold, width=max(2, int(2 * s)))
    draw.arc((cx + 5 * s, cy - 7 * s, cx + 11 * s, cy), start=270, end=90, fill=gold, width=max(2, int(2 * s)))
    draw.rectangle((cx - 2 * s, cy + 2 * s, cx + 2 * s, cy + 7 * s), fill=gold)
    draw.rounded_rectangle((cx - 6 * s, cy + 6 * s, cx + 6 * s, cy + 10 * s), radius=2, fill=dark_gold)


def fit_team_name_lines(
    draw: ImageDraw.ImageDraw,
    team_name: str,
    team_code: str | None,
    max_width: int,
    max_lines: int = 2,
    start_size: int = 12,
    min_size: int = 9,
) -> tuple[list[str], ImageFont.FreeTypeFont | ImageFont.ImageFont]:
    """Fit full team name via font scaling / 2-line word wrap before using team_code."""
    candidates = [team_name.strip() or "-"]
    if team_code and team_code.strip() and team_code.strip() != team_name.strip():
        candidates.append(team_code.strip())

    full = candidates[0]
    for size in range(start_size, max(min_size, 10) - 1, -1):
        font = FONTS.get("segoeuib.ttf", size)
        if draw.textlength(full, font=font) <= max_width:
            return [full], font

    if max_lines >= 2:
        for size in range(min(start_size, 12), min_size - 1, -1):
            font = FONTS.get("segoeuib.ttf", size)
            words = full.split()
            if len(words) >= 2:
                lines: list[str] = []
                cur = words[0]
                for w in words[1:]:
                    trial = f"{cur} {w}"
                    if draw.textlength(trial, font=font) <= max_width:
                        cur = trial
                    else:
                        lines.append(cur)
                        cur = w
                lines.append(cur)
                if len(lines) <= 2 and all(draw.textlength(ln, font=font) <= max_width for ln in lines):
                    return lines, font

    if len(candidates) > 1:
        code = candidates[1]
        for size in range(start_size, min_size - 1, -1):
            font = FONTS.get("segoeuib.ttf", size)
            if draw.textlength(code, font=font) <= max_width:
                return [code], font

    font = FONTS.get("segoeuib.ttf", min_size)
    if max_lines >= 2:
        words = full.split()
        if len(words) >= 2:
            mid = len(words) // 2
            l1 = " ".join(words[:mid])
            l2 = " ".join(words[mid:])
            while len(l1) > 3 and draw.textlength(l1, font=font) > max_width:
                l1 = l1[:-2] + "…"
            while len(l2) > 3 and draw.textlength(l2, font=font) > max_width:
                l2 = l2[:-2] + "…"
            return [l1, l2], font

    truncated = full
    while len(truncated) > 3 and draw.textlength(truncated + "…", font=font) > max_width:
        truncated = truncated[:-1]
    return [truncated + "…" if truncated != full else truncated], font


def draw_text_centered(
    draw: ImageDraw.ImageDraw,
    cx: int,
    cy: int,
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    fill: tuple[int, int, int],
) -> None:
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    draw.text((cx - tw / 2 - bbox[0], cy - th / 2 - bbox[1]), text, fill=fill, font=font)


def draw_pill(
    draw: ImageDraw.ImageDraw,
    x2: int,
    cy: int,
    text: str,
    bg: tuple[int, int, int],
    fg: tuple[int, int, int],
    font_size: int = 10,
    pad_x: int = 6,
    height: int = 17,
) -> int:
    font = FONTS.get("segoeuib.ttf", font_size)
    tw = int(math.ceil(draw.textlength(text, font=font)))
    w = tw + pad_x * 2
    x1 = x2 - w
    y1 = cy - height // 2
    y2 = y1 + height
    draw.rounded_rectangle((x1, y1, x2, y2), radius=height // 2, fill=bg)
    draw_text_centered(draw, (x1 + x2) // 2, cy, text, font, fg)
    return x1


def draw_pitch(img: Image.Image) -> None:
    draw = ImageDraw.Draw(img)
    x1, y1, x2, y2 = 706, 22, 1214, 212
    cx = (x1 + x2) // 2
    cy = (y1 + y2) // 2

    draw.rounded_rectangle((x1, y1, x2, y2), radius=16, outline=PITCH_LINE, width=4)
    draw.line((cx, y1, cx, y2), fill=PITCH_LINE, width=4)
    draw.ellipse((cx - 46, cy - 46, cx + 46, cy + 46), outline=PITCH_LINE, width=4)
    draw.ellipse((cx - 24, cy - 24, cx + 24, cy + 24), fill=PITCH_LINE)
    r_pent = 11
    pent_pts = [
        (cx + r_pent * math.cos(math.radians(-90 + 72 * i)), cy + r_pent * math.sin(math.radians(-90 + 72 * i)))
        for i in range(5)
    ]
    draw.polygon(pent_pts, fill=(100, 150, 58), outline=PITCH_LINE)
    draw.rectangle((x1, cy - 56, x1 + 64, cy + 56), outline=PITCH_LINE, width=4)
    draw.rectangle((x1, cy - 26, x1 + 24, cy + 26), outline=PITCH_LINE, width=4)
    draw.rectangle((x2 - 64, cy - 56, x2, cy + 56), outline=PITCH_LINE, width=4)
    draw.rectangle((x2 - 24, cy - 26, x2, cy + 26), outline=PITCH_LINE, width=4)


def draw_team_row(
    img: Image.Image,
    box: tuple[int, int, int, int],
    team: dict[str, Any] | None,
    placeholder: str,
    score_text: str | None,
    is_winner: bool,
    is_loser: bool,
    is_host: bool,
    is_wo: bool,
    theme: dict[str, Any],
    logo_size: int = 26,
    start_font: int = 11,
) -> None:
    x1, y1, x2, y2 = box
    cy = (y1 + y2) // 2
    draw = ImageDraw.Draw(img)

    bg = theme["row_win_bg"] if is_winner else (theme["row_lose_bg"] if is_loser else theme["row_bg"])
    border = theme["row_win_border"] if is_winner else (theme["row_lose_border"] if is_loser else theme["row_border"])
    border_w = 2 if is_winner else 1
    draw.rounded_rectangle(box, radius=7, fill=bg, outline=border, width=border_w)

    logo_x = x1 + 6
    logo_y = cy - logo_size // 2

    if team is None:
        draw.ellipse(
            (logo_x, logo_y, logo_x + logo_size, logo_y + logo_size),
            fill=theme["placeholder_dot_fill"],
            outline=theme["placeholder_dot_border"],
            width=1,
        )
        text_x = logo_x + logo_size + 7
        avail = max(40, x2 - text_x - 8)
        lines, used_font = fit_team_name_lines(
            draw, placeholder, None, avail, max_lines=2, start_size=max(9, start_font - 1), min_size=8
        )
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=used_font)
            th = bbox[3] - bbox[1]
            draw.text((text_x, cy - th / 2 - bbox[1]), lines[0], fill=theme["text_dim"], font=used_font)
        else:
            line_h = getattr(used_font, "size", 9) + 2
            top_y = cy - line_h
            for i, ln in enumerate(lines[:2]):
                draw.text((text_x, top_y + i * line_h), ln, fill=theme["text_dim"], font=used_font)
        return

    ring = theme["row_win_border"] if is_winner else (theme["ring_lose"] if is_loser else theme["ring_default"])
    avatar = make_circle_logo(
        team.get("logo_path"),
        str(team.get("team_name") or "-"),
        logo_size,
        dimmed=is_loser,
        border_color=ring,
    )
    paste_rgba(img, avatar, logo_x, logo_y)

    right_cursor = x2 - 6
    if is_winner:
        tick_fg = (20, 24, 14) if theme["dark"] else (255, 255, 255)
        draw_checkmark(draw, right_cursor - 8, cy, 8, theme["row_win_border"], tick_fg=tick_fg)
        right_cursor -= 20

    if score_text is not None:
        score_font = FONTS.get("segoeuib.ttf", 13)
        sw = max(21, int(math.ceil(draw.textlength(score_text, font=score_font))) + 9)
        s_bg = theme["badge_wo_bg"] if is_wo else (theme["score_win_bg"] if is_winner else theme["score_bg"])
        s_fg = theme["badge_wo_fg"] if is_wo else (theme["score_win_fg"] if is_winner else (theme["text_dim"] if is_loser else theme["score_fg"]))
        draw.rounded_rectangle((right_cursor - sw, cy - 10, right_cursor, cy + 10), radius=5, fill=s_bg)
        draw_text_centered(draw, right_cursor - sw // 2, cy, score_text, score_font, s_fg)
        right_cursor -= sw + 4

    if is_host:
        host_bg = (22, 52, 44) if (theme["dark"] and is_loser) else (theme["badge_host_bg"] if not is_loser else (216, 222, 210))
        host_fg = theme["text_dim"] if is_loser else theme["badge_host_fg"]
        right_cursor = draw_pill(
            draw, right_cursor, cy, "HOST", host_bg, host_fg, font_size=8, pad_x=4, height=15
        ) - 4

    text_x = logo_x + logo_size + 7
    avail_w = max(40, right_cursor - text_x)
    text_col = theme["text_dim"] if is_loser else theme["text_primary"]
    lines, used_font = fit_team_name_lines(
        draw,
        str(team.get("team_name") or "-"),
        team.get("team_code"),
        avail_w,
        max_lines=2,
        start_size=start_font,
        min_size=9,
    )

    if len(lines) == 1:
        bbox = draw.textbbox((0, 0), lines[0], font=used_font)
        th = bbox[3] - bbox[1]
        draw.text((text_x, cy - th / 2 - bbox[1]), lines[0], fill=text_col, font=used_font)
    else:
        line_h = getattr(used_font, "size", 10) + 2
        total_h = line_h * len(lines)
        start_y = cy - total_h / 2
        for idx, ln in enumerate(lines[:2]):
            draw.text((text_x, start_y + idx * line_h), ln, fill=text_col, font=used_font)


def draw_card_header(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    label: str,
    theme: dict[str, Any],
    is_featured: bool = False,
) -> int:
    """Draw card header bar (gold ribbon on dark-teal theme, clean muted text on plain)."""
    x1, y1, x2, _ = box
    if not theme["dark"]:
        lbl_font = FONTS.get("segoeuib.ttf", 11)
        draw.text((x1 + 10, y1 + 6), label, fill=theme["header_fg"], font=lbl_font)
        return y1 + 25

    hdr_h = 22 if is_featured else 19
    bar_fill = theme["header_bar_final"] if is_featured else theme["header_bar"]
    draw.rounded_rectangle((x1 + 2, y1 + 2, x2 - 2, y1 + hdr_h), radius=7, fill=bar_fill)
    draw.rectangle((x1 + 2, y1 + hdr_h - 6, x2 - 2, y1 + hdr_h), fill=bar_fill)
    lbl_size = 11 if is_featured else (9 if len(label) >= 24 else 10)
    lbl_font = FONTS.get("segoeuib.ttf", lbl_size)
    draw.text((x1 + 10, y1 + (4 if is_featured else 3)), label, fill=theme["header_fg"], font=lbl_font)
    return y1 + hdr_h + 3


def draw_match_card(
    img: Image.Image,
    box: tuple[int, int, int, int],
    slot: dict[str, Any],
    theme: dict[str, Any],
    logo_size: int = 26,
    start_font: int = 11,
    is_featured: bool = False,
) -> None:
    x1, y1, x2, y2 = box
    slot_type = slot.get("type", "MATCH")
    label = str(slot.get("title") or slot.get("label") or "")

    # BYE card: single clean team row (never an empty second slot)
    if slot_type == "BYE":
        if theme["dark"]:
            # Vertically compact BYE card inside its slot so faces/jerseys stay cleaner
            slot_h = y2 - y1
            bye_h = min(slot_h, 74)
            cy = (y1 + y2) // 2
            by1 = cy - bye_h // 2
            by2 = by1 + bye_h
            box = (x1, by1, x2, by2)
            x1, y1, x2, y2 = box

        draw_rounded_rect_with_shadow(
            img,
            box,
            radius=10 if theme["dark"] else 12,
            fill=theme["card_bg"],
            outline=theme["card_border"],
            outline_w=2,
            shadow_color=theme["card_shadow"],
            alpha_fill=242 if theme["dark"] else None,
        )
        draw = ImageDraw.Draw(img)
        inner_top = draw_card_header(draw, box, label, theme, is_featured=False)
        hdr_cy = y1 + (10 if theme["dark"] else 14)
        draw_pill(draw, x2 - 8, hdr_cy, "BYE", theme["badge_bye_bg"], theme["badge_bye_fg"], font_size=9, pad_x=6, height=15)

        team = slot.get("advancing_team") or slot.get("team_a")
        footer_pad = 16 if theme["dark"] else 24
        row_box = (x1 + 7, inner_top, x2 - 7, y2 - footer_pad)
        draw_team_row(
            img,
            row_box,
            team,
            "Menunggu tim",
            score_text=None,
            is_winner=False,
            is_loser=False,
            is_host=False,
            is_wo=False,
            theme=theme,
            logo_size=logo_size + 2,
            start_font=start_font,
        )
        sub_font = FONTS.get("seguisb.ttf", 9 if theme["dark"] else 10)
        draw_text_centered(draw, (x1 + x2) // 2, y2 - (8 if theme["dark"] else 12), "Langsung Babak 12 Besar", sub_font, theme["text_muted"])
        return

    outline_col = theme["row_win_border"] if is_featured and theme["dark"] else theme["card_border"]
    outline_w = 3 if (is_featured and theme["dark"]) else 2
    draw_rounded_rect_with_shadow(
        img,
        box,
        radius=10 if theme["dark"] else 12,
        fill=theme["card_bg"],
        outline=outline_col,
        outline_w=outline_w,
        shadow_color=theme["card_shadow"],
        alpha_fill=242 if theme["dark"] else None,
    )
    draw = ImageDraw.Draw(img)
    inner_top = draw_card_header(draw, box, label, theme, is_featured=is_featured)
    hdr_cy = y1 + (12 if is_featured and theme["dark"] else (10 if theme["dark"] else 14))

    status = str(slot.get("status") or "PENDING")
    is_wo = bool(slot.get("is_walkover"))
    winner_side = slot.get("winner_side")

    if is_wo:
        draw_pill(draw, x2 - 8, hdr_cy, "WO", theme["badge_wo_bg"], theme["badge_wo_fg"], font_size=9, pad_x=6, height=15)
    elif status in ("COMPLETED", "DONE") and winner_side:
        done_pill = "SELESAI (GG)" if slot.get("badge") == "GG" else "SELESAI"
        draw_pill(draw, x2 - 8, hdr_cy, done_pill, theme["badge_lolos_bg"], theme["badge_lolos_fg"], font_size=8, pad_x=5, height=15)
    elif slot.get("badge"):
        draw_pill(draw, x2 - 8, hdr_cy, str(slot["badge"]), theme["badge_host_bg"], theme["badge_host_fg"], font_size=8, pad_x=5, height=15)

    inner_bot = y2 - 6
    gap = 4
    row_h = max(24, (inner_bot - inner_top - gap) // 2)

    team_a = slot.get("team_a")
    team_b = slot.get("team_b")
    score_a = slot.get("score_a")
    score_b = slot.get("score_b")
    show_score = (not is_wo) and (score_a is not None or score_b is not None)

    score_a_txt = str(score_a) if show_score and score_a is not None else None
    score_b_txt = str(score_b) if show_score and score_b is not None else None
    if is_wo:
        score_a_txt = "W" if winner_side == "A" else ("L" if winner_side == "B" else "WO")
        score_b_txt = "W" if winner_side == "B" else ("L" if winner_side == "A" else "WO")

    draw_team_row(
        img,
        (x1 + 7, inner_top, x2 - 7, inner_top + row_h),
        team_a,
        str(slot.get("placeholder_a") or "Menunggu pemenang"),
        score_text=score_a_txt,
        is_winner=winner_side == "A",
        is_loser=winner_side == "B",
        is_host=bool(slot.get("host_side", "A" if team_a else None) == "A" and team_a is not None),
        is_wo=is_wo,
        theme=theme,
        logo_size=logo_size,
        start_font=start_font,
    )
    draw_team_row(
        img,
        (x1 + 7, inner_top + row_h + gap, x2 - 7, inner_top + 2 * row_h + gap),
        team_b,
        str(slot.get("placeholder_b") or "Menunggu pemenang"),
        score_text=score_b_txt,
        is_winner=winner_side == "B",
        is_loser=winner_side == "A",
        is_host=bool(slot.get("host_side") == "B" and team_b is not None),
        is_wo=is_wo,
        theme=theme,
        logo_size=logo_size,
        start_font=start_font,
    )


def draw_mini_group_card(
    img: Image.Image,
    box: tuple[int, int, int, int],
    group: dict[str, Any],
    theme: dict[str, Any],
) -> None:
    x1, y1, x2, y2 = box
    draw_rounded_rect_with_shadow(
        img,
        box,
        radius=10 if theme["dark"] else 12,
        fill=theme["card_bg"],
        outline=theme["card_border"],
        outline_w=2,
        shadow_color=theme["card_shadow"],
        alpha_fill=242 if theme["dark"] else None,
    )
    draw = ImageDraw.Draw(img)

    code = str(group.get("group_code") or "X")
    is_final = bool(group.get("is_final"))
    rows = group.get("rows") or []
    mg_title = str(group.get("title") or f"MINI-GRUP {code} • BO2 AGREGAT")

    inner_top = draw_card_header(draw, box, mg_title, theme, is_featured=False)
    hdr_cy = y1 + (10 if theme["dark"] else 15)

    hdr_font = FONTS.get("segoeuib.ttf" if theme["dark"] else "seguisb.ttf", 10)
    hdr_col = theme["header_fg"] if theme["dark"] else theme["text_muted"]
    draw.text((x2 - 72, y1 + (3 if theme["dark"] else 9)), "SG", fill=hdr_col, font=hdr_font)
    draw.text((x2 - 37, y1 + (3 if theme["dark"] else 9)), "PT", fill=hdr_col, font=hdr_font)

    if is_final:
        draw_pill(draw, x2 - 80, hdr_cy, "FINAL", theme["badge_lolos_bg"], theme["badge_lolos_fg"], font_size=8, pad_x=5, height=14)

    inner_bot = y2 - 6
    gap = 4
    row_h = max(22, (inner_bot - inner_top - gap * 2) // 3)
    logo_sz = 22 if row_h < 38 else 24

    for i in range(3):
        ry1 = inner_top + i * (row_h + gap)
        ry2 = ry1 + row_h
        rcy = (ry1 + ry2) // 2
        row_box = (x1 + 7, ry1, x2 - 7, ry2)

        if i >= len(rows):
            draw.rounded_rectangle(row_box, radius=6, fill=theme["row_bg"], outline=theme["row_border"], width=1)
            placeholder = str(group.get("placeholder") or f"Pemenang 12 Besar {code}{i + 1}")
            fnt = FONTS.get("seguisb.ttf", 10)
            draw.text((x1 + 16, rcy - 6), placeholder, fill=theme["text_dim"], font=fnt)
            continue

        item = rows[i]
        qualified = is_final and i < 2 and not item.get("three_way_tie")
        eliminated = is_final and i >= 2 and not item.get("three_way_tie")
        bg = theme["row_win_bg"] if qualified else (theme["row_lose_bg"] if eliminated else theme["row_bg"])
        border = theme["row_win_border"] if qualified else (theme["row_lose_border"] if eliminated else theme["row_border"])
        draw.rounded_rectangle(row_box, radius=6, fill=bg, outline=border, width=2 if qualified else 1)

        rank_bg = theme["badge_gold_bg"] if qualified else (theme["rank_lose_bg"] if eliminated else theme["rank_bg"])
        rank_fg = theme["badge_gold_fg"] if qualified else (theme["text_dim"] if eliminated else theme["rank_fg"])
        rank_cx = x1 + 19
        draw.ellipse((rank_cx - 8, rcy - 8, rank_cx + 8, rcy + 8), fill=rank_bg)
        draw_text_centered(draw, rank_cx, rcy, str(i + 1), FONTS.get("segoeuib.ttf", 10), rank_fg)

        avatar = make_circle_logo(
            item.get("logo_path"),
            str(item.get("team_name") or "-"),
            logo_sz,
            dimmed=eliminated,
            border_color=border,
        )
        paste_rgba(img, avatar, x1 + 31, rcy - logo_sz // 2)

        gd = int(item.get("goal_difference") or 0)
        gd_str = f"+{gd}" if gd > 0 else str(gd)
        pts_str = str(item.get("points") or 0)

        col_fg = theme["text_dim"] if eliminated else theme["text_primary"]
        # Separate SG and PT columns cleanly
        draw.rounded_rectangle((x2 - 77, rcy - 9, x2 - 49, rcy + 9), radius=5, fill=theme["score_bg"])
        draw_text_centered(draw, x2 - 63, rcy, gd_str, FONTS.get("seguisb.ttf", 10), col_fg)
        draw.rounded_rectangle(
            (x2 - 44, rcy - 9, x2 - 13, rcy + 9),
            radius=5,
            fill=theme["score_win_bg"] if qualified else theme["score_bg"],
        )
        draw_text_centered(
            draw,
            x2 - 29,
            rcy,
            pts_str,
            FONTS.get("segoeuib.ttf", 11),
            theme["score_win_fg"] if qualified else col_fg,
        )

        name_x = x1 + 31 + logo_sz + 5
        avail_w = max(40, (x2 - 82) - name_x)
        lines, used_font = fit_team_name_lines(
            draw,
            str(item.get("team_name") or "-"),
            item.get("team_code"),
            avail_w,
            max_lines=2,
            start_size=11,
            min_size=8,
        )
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=used_font)
            th = bbox[3] - bbox[1]
            draw.text((name_x, rcy - th / 2 - bbox[1]), lines[0], fill=col_fg, font=used_font)
        else:
            lh = getattr(used_font, "size", 9) + 1
            sy = rcy - (lh * len(lines)) / 2
            for li, ln in enumerate(lines[:2]):
                draw.text((name_x, sy + li * lh), ln, fill=col_fg, font=used_font)


def draw_connectors(
    img: Image.Image,
    outer_y1s: list[int],
    outer_h: int,
    r12_y1s: list[int],
    r12_h: int,
    mg_box_y1: int,
    mg_box_y2: int,
    sf_box_y1: int,
    sf_box_y2: int,
    gf_box_y1: int,
    line_color: tuple[int, int, int],
) -> None:
    draw = ImageDraw.Draw(img)
    w = 3

    outer_cys = [y1 + outer_h // 2 for y1 in outer_y1s]
    r12_cys = [y1 + r12_h // 2 for y1 in r12_y1s]
    mg_cy = (mg_box_y1 + mg_box_y2) // 2

    for p_idx, r_cy in enumerate(r12_cys):
        cy_top = outer_cys[p_idx * 2]
        cy_bot = outer_cys[p_idx * 2 + 1]
        draw.line((344, cy_top, 356, cy_top), fill=line_color, width=w)
        draw.line((344, cy_bot, 356, cy_bot), fill=line_color, width=w)
        draw.line((356, cy_top, 356, cy_bot), fill=line_color, width=w)
        draw.line((356, r_cy, 368, r_cy), fill=line_color, width=w)

        draw.line((1576, cy_top, 1564, cy_top), fill=line_color, width=w)
        draw.line((1576, cy_bot, 1564, cy_bot), fill=line_color, width=w)
        draw.line((1564, cy_top, 1564, cy_bot), fill=line_color, width=w)
        draw.line((1564, r_cy, 1552, r_cy), fill=line_color, width=w)

    for cy in r12_cys:
        draw.line((654, cy, 667, cy), fill=line_color, width=w)
        draw.line((1266, cy, 1253, cy), fill=line_color, width=w)
    draw.line((667, r12_cys[0], 667, r12_cys[2]), fill=line_color, width=w)
    draw.line((667, mg_cy, 680, mg_cy), fill=line_color, width=w)
    draw.line((1253, r12_cys[0], 1253, r12_cys[2]), fill=line_color, width=w)
    draw.line((1253, mg_cy, 1240, mg_cy), fill=line_color, width=w)

    # Mini-Grup X/Y -> SF1 / SF2
    draw.line((815, mg_box_y2, 815, sf_box_y1), fill=line_color, width=w)
    draw.line((1105, mg_box_y2, 1105, sf_box_y1), fill=line_color, width=w)

    # SF1 & SF2 -> Grand Final
    mid_y = (sf_box_y2 + gf_box_y1) // 2
    draw.line((815, sf_box_y2, 815, mid_y), fill=line_color, width=w)
    draw.line((1105, sf_box_y2, 1105, mid_y), fill=line_color, width=w)
    draw.line((815, mid_y, 1105, mid_y), fill=line_color, width=w)
    draw.line((960, mid_y, 960, gf_box_y1), fill=line_color, width=w)


def render_bracket(data: dict[str, Any], out_path: Path) -> None:
    custom_bg = load_custom_background(data)
    use_stadium_bg = custom_bg is not None
    theme = THEME_DARK_GOLD if use_stadium_bg else THEME_PLAIN

    if use_stadium_bg:
        img = custom_bg
        # Outer columns hug the safe pockets around Hayato/Maxim (left) & Kelly/Moco (right)
        # keeping faces (y ~ 225..395 and 530..735) clearly visible while staying generous.
        outer_y1s = [22, 124, 412, 746, 848, 950]
        outer_h = 96
        outer_logo_sz = 24
        outer_font_sz = 11

        r12_y1s = [70, 560, 888]
        r12_h = 104
        r12_logo_sz = 24
        r12_font_sz = 11

        # Center stack placed cleanly below the top-center AVOID CITY TOURNAMENT shield (y > 432)
        mg_y1, mg_y2 = 440, 586
        sf_y1, sf_y2 = 602, 706
        gf_box = (735, 722, 1185, 838)
        tp_box = (770, 848, 1150, 940)
        champ_box = (755, 948, 1165, 998)
        phase_box = (775, 952, 1145, 994)
        footer_y_title = 1018
        footer_y_sub = 1038
        footer_y_meta = 1058
    else:
        img = Image.new("RGB", (CANVAS_W, CANVAS_H), BG_LEFT)
        draw = ImageDraw.Draw(img)
        draw.rectangle((CANVAS_W // 2, 0, CANVAS_W, CANVAS_H), fill=BG_RIGHT)
        draw_pitch(img)

        outer_y1s = [36 + i * 150 for i in range(6)]
        outer_h = 122
        outer_logo_sz = 28
        outer_font_sz = 12

        r12_y1s = [111 + i * 300 for i in range(3)]
        r12_h = 122
        r12_logo_sz = 26
        r12_font_sz = 11

        mg_y1, mg_y2 = 232, 422
        sf_y1, sf_y2 = 446, 576
        gf_box = (755, 600, 1165, 734)
        tp_box = (775, 748, 1145, 874)
        champ_box = (755, 886, 1165, 944)
        phase_box = (785, 892, 1135, 936)
        footer_y_title = 976
        footer_y_sub = 1016
        footer_y_meta = 1051

    draw_connectors(
        img,
        outer_y1s,
        outer_h,
        r12_y1s,
        r12_h,
        mg_y1,
        mg_y2,
        sf_y1,
        sf_y2,
        gf_box[1],
        line_color=theme["line"],
    )

    left_outer = data.get("left_outer") or []
    right_outer = data.get("right_outer") or []
    for i in range(6):
        y1 = outer_y1s[i]
        if i < len(left_outer):
            draw_match_card(img, (24, y1, 344, y1 + outer_h), left_outer[i], theme=theme, logo_size=outer_logo_sz, start_font=outer_font_sz)
        if i < len(right_outer):
            draw_match_card(img, (1576, y1, 1896, y1 + outer_h), right_outer[i], theme=theme, logo_size=outer_logo_sz, start_font=outer_font_sz)

    left_12 = data.get("left_12") or []
    right_12 = data.get("right_12") or []
    for i in range(3):
        y1 = r12_y1s[i]
        if i < len(left_12):
            draw_match_card(img, (368, y1, 654, y1 + r12_h), left_12[i], theme=theme, logo_size=r12_logo_sz, start_font=r12_font_sz)
        if i < len(right_12):
            draw_match_card(img, (1266, y1, 1552, y1 + r12_h), right_12[i], theme=theme, logo_size=r12_logo_sz, start_font=r12_font_sz)

    mini_x = data.get("mini_group_x") or {"group_code": "X", "rows": [], "is_final": False}
    mini_y = data.get("mini_group_y") or {"group_code": "Y", "rows": [], "is_final": False}
    draw_mini_group_card(img, (680, mg_y1, 950, mg_y2), mini_x, theme=theme)
    draw_mini_group_card(img, (970, mg_y1, 1240, mg_y2), mini_y, theme=theme)

    sf1 = data.get("semifinal_1") or {"title": "SEMIFINAL 1 • BO3 LIVE", "type": "MATCH", "placeholder_a": "Juara Grup X", "placeholder_b": "Runner-up Grup Y"}
    sf2 = data.get("semifinal_2") or {"title": "SEMIFINAL 2 • BO3 LIVE", "type": "MATCH", "placeholder_a": "Juara Grup Y", "placeholder_b": "Runner-up Grup X"}
    draw_match_card(img, (680, sf_y1, 950, sf_y2), sf1, theme=theme, logo_size=24, start_font=11)
    draw_match_card(img, (970, sf_y1, 1240, sf_y2), sf2, theme=theme, logo_size=24, start_font=11)

    grand_final = data.get("grand_final") or {"title": "GRAND FINAL • BO3 LIVE", "type": "MATCH", "placeholder_a": "Pemenang SF 1", "placeholder_b": "Pemenang SF 2"}
    third_place = data.get("third_place") or {"title": "PEREBUTAN JUARA 3 • BO3 LIVE", "type": "MATCH", "placeholder_a": "Kalah SF 1", "placeholder_b": "Kalah SF 2"}
    draw_match_card(img, gf_box, grand_final, theme=theme, logo_size=30, start_font=12, is_featured=True)
    draw_match_card(img, tp_box, third_place, theme=theme, logo_size=24, start_font=11)

    champion = data.get("champion")
    if champion:
        cx1, cy1, cx2, cy2 = champ_box
        ccy = (cy1 + cy2) // 2
        draw_rounded_rect_with_shadow(
            img,
            champ_box,
            radius=12,
            fill=theme["champ_bg"],
            outline=theme["row_win_border"],
            outline_w=3,
            shadow_color=theme["card_shadow"],
        )
        draw = ImageDraw.Draw(img)
        draw_trophy_icon(draw, cx1 + 26, ccy, 24)
        draw_pill(draw, cx1 + 114, ccy, "JUARA 1", theme["row_win_border"], (18, 22, 12) if theme["dark"] else (255, 255, 255), font_size=10, pad_x=7, height=19)
        avatar = make_circle_logo(
            champion.get("logo_path"),
            str(champion.get("team_name") or "-"),
            34,
            dimmed=False,
            border_color=theme["row_win_border"],
        )
        paste_rgba(img, avatar, cx1 + 122, ccy - 17)
        lines, fnt = fit_team_name_lines(
            draw,
            str(champion.get("team_name") or "-"),
            champion.get("team_code"),
            (cx2 - 14) - (cx1 + 166),
            max_lines=2,
            start_size=14,
            min_size=10,
        )
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=fnt)
            th = bbox[3] - bbox[1]
            draw.text((cx1 + 166, ccy - th / 2 - bbox[1]), lines[0], fill=theme["champ_fg"], font=fnt)
        else:
            lh = getattr(fnt, "size", 11) + 2
            sy = ccy - lh
            for li, ln in enumerate(lines[:2]):
                draw.text((cx1 + 166, sy + li * lh), ln, fill=theme["champ_fg"], font=fnt)
    else:
        phase_text = str(data.get("phase_label") or "OFFICIAL BRACKET • BO2 AGREGAT / BO3 LIVE")
        pcy = (phase_box[1] + phase_box[3]) // 2
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle(phase_box, radius=21, fill=theme["phase_bg"], outline=theme["phase_border"], width=2)
        draw_text_centered(draw, 960, pcy, phase_text, FONTS.get("segoeuib.ttf", 12), theme["text_primary"] if theme["dark"] else (255, 255, 255))

    draw = ImageDraw.Draw(img)
    title_top = str(data.get("footer_title") or "AVOID CITY")
    title_sub = str(data.get("footer_subtitle") or "TOURNAMENT S1 BRACKET")
    meta_line = str(data.get("footer_meta") or "")

    if use_stadium_bg:
        # Compact dark pill footer matching stadium bottom turf cleanly
        combined_title = f"{title_top} • {title_sub}"
        draw.rounded_rectangle((670, 1004, 1250, 1072), radius=12, fill=(10, 22, 22), outline=(140, 114, 46), width=1)
        draw_text_centered(draw, 960, footer_y_title + 2, combined_title, FONTS.get("segoeuib.ttf", 17), theme["text_footer"])
        if meta_line:
            draw_text_centered(draw, 960, footer_y_meta - 6, meta_line, FONTS.get("seguisb.ttf", 14), theme["text_footer_sub"])
    else:
        draw_text_centered(draw, 960, footer_y_title, title_top, FONTS.get("segoeuib.ttf", 34), theme["text_footer"])
        draw_text_centered(draw, 960, footer_y_sub, title_sub, FONTS.get("segoeuib.ttf", 24), theme["text_footer"])
        if meta_line:
            draw_text_centered(draw, 960, footer_y_meta, meta_line, FONTS.get("seguisb.ttf", 17), theme["text_footer_sub"])

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="PNG", optimize=True)


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: render_avoid_city_bracket.py <output_png_path>\n")
        return 2
    out_path = Path(sys.argv[1])
    raw = sys.stdin.read()
    data = json.loads(raw)
    render_bracket(data, out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
