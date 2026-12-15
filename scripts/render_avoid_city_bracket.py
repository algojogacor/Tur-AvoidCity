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

BG_LEFT = (119, 171, 63)      # #77AB3F
BG_RIGHT = (82, 128, 55)      # #528037
PITCH_LINE = (245, 248, 240)  # #F5F8F0
LINE_COLOR = (236, 243, 227)  # #ECF3E3

CARD_BG = (245, 248, 240)     # #F5F8F0
CARD_BORDER = (206, 221, 189)
CARD_SHADOW = (48, 79, 30)

ROW_BG = (255, 255, 255)
ROW_BORDER = (220, 230, 209)
ROW_WIN_BG = (255, 247, 214)
ROW_WIN_BORDER = (217, 155, 0)
ROW_LOSE_BG = (226, 231, 220)
ROW_LOSE_BORDER = (197, 206, 187)

TEXT_DARK = (34, 60, 22)
TEXT_MUTED = (95, 118, 79)
TEXT_DIM = (122, 136, 113)
TEXT_WHITE = (255, 255, 255)
TEXT_FOOTER_SUB = (234, 244, 222)

BADGE_HOST_BG = (230, 242, 216)
BADGE_HOST_FG = (55, 97, 32)
BADGE_BYE_BG = (219, 241, 206)
BADGE_BYE_FG = (41, 94, 27)
BADGE_WO_BG = (253, 232, 224)
BADGE_WO_FG = (176, 52, 24)
BADGE_GOLD_BG = (254, 240, 184)
BADGE_GOLD_FG = (138, 90, 0)
BADGE_LOLOS_BG = (214, 242, 214)
BADGE_LOLOS_FG = (24, 108, 45)
BADGE_BRONZE_BG = (248, 232, 212)
BADGE_BRONZE_FG = (146, 82, 22)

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

ROOT = Path(__file__).resolve().parent.parent
FONTS_DIR = ROOT / "tournament-ops" / "fonts"
DEFAULT_BG_PATH = ROOT / "tournament-ops" / "assets" / "bracket-bg-avoid-city-s1.png"


def load_custom_background(data: dict[str, Any]) -> Image.Image | None:
    """Load the static stadium background PNG; returns None to trigger plain-green fallback."""
    candidates: list[Path] = []
    explicit = data.get("background_path")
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
        words = [w for w in cleaned.split() if w]
    if not words:
        return "TM"
    if len(words) == 1:
        return words[0][:3]
    return "".join(w[0] for w in words[:3])


def make_circle_logo(
    logo_path: str | None,
    team_name: str,
    size: int,
    dimmed: bool = False,
    border_color: tuple[int, int, int] = (196, 210, 182),
) -> Image.Image:
    """Create a square RGBA circular avatar with center crop and border."""
    aa = 2
    hi = size * aa
    canvas = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))

    fill_img: Image.Image | None = None
    if logo_path:
        p = Path(logo_path)
        if p.exists() and p.is_file():
            try:
                with Image.open(p) as raw:
                    rgba = raw.convert("RGBA")
                    fitted = ImageOps.fit(
                        rgba,
                        (hi, hi),
                        method=Image.Resampling.LANCZOS,
                        centering=(0.5, 0.5),
                    )
                    bg = Image.new("RGBA", (hi, hi), (255, 255, 255, 255))
                    bg.alpha_composite(fitted)
                    fill_img = bg
            except Exception:
                fill_img = None

    if fill_img is None:
        idx = sum(ord(c) for c in team_name) % len(INITIAL_PALETTE)
        col = INITIAL_PALETTE[idx]
        fill_img = Image.new("RGBA", (hi, hi), (*col, 255))
        d = ImageDraw.Draw(fill_img)
        initials = team_initials(team_name)
        fnt = FONTS.get("segoeuib.ttf", max(16, int(hi * 0.36)))
        bbox = d.textbbox((0, 0), initials, font=fnt)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        d.text(
            ((hi - tw) / 2 - bbox[0], (hi - th) / 2 - bbox[1]),
            initials,
            fill=(255, 255, 255, 255),
            font=fnt,
        )

    if dimmed:
        fade = Image.new("RGBA", (hi, hi), (*ROW_LOSE_BG, 115))
        fill_img = Image.alpha_composite(fill_img, fade)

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
    shadow_offset: int = 4,
) -> None:
    x1, y1, x2, y2 = box
    draw = ImageDraw.Draw(img)
    if shadow_offset > 0:
        draw.rounded_rectangle(
            (x1 + 2, y1 + shadow_offset, x2 + 2, y2 + shadow_offset),
            radius=radius,
            fill=CARD_SHADOW,
        )
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=outline_w)


def draw_checkmark(draw: ImageDraw.ImageDraw, cx: int, cy: int, radius: int, bg: tuple[int, int, int]) -> None:
    draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=bg)
    pts = [
        (cx - radius * 0.45, cy + radius * 0.02),
        (cx - radius * 0.12, cy + radius * 0.36),
        (cx + radius * 0.48, cy - radius * 0.34),
    ]
    draw.line(pts, fill=(255, 255, 255), width=max(2, radius // 3), joint="curve")


def draw_trophy_icon(draw: ImageDraw.ImageDraw, cx: int, cy: int, size: int) -> None:
    gold = (217, 155, 0)
    dark_gold = (158, 104, 0)
    s = size / 24.0
    # Cup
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
    # Handles
    draw.arc(
        (cx - 11 * s, cy - 7 * s, cx - 5 * s, cy + 0 * s),
        start=90,
        end=270,
        fill=dark_gold,
        width=max(2, int(2 * s)),
    )
    draw.arc(
        (cx + 5 * s, cy - 7 * s, cx + 11 * s, cy + 0 * s),
        start=270,
        end=90,
        fill=dark_gold,
        width=max(2, int(2 * s)),
    )
    # Stem & base
    draw.rectangle((cx - 2 * s, cy + 2 * s, cx + 2 * s, cy + 7 * s), fill=gold)
    draw.rounded_rectangle((cx - 6 * s, cy + 6 * s, cx + 6 * s, cy + 10 * s), radius=2, fill=dark_gold)


def fit_team_name_lines(
    draw: ImageDraw.ImageDraw,
    team_name: str,
    team_code: str | None,
    max_width: int,
    max_lines: int = 2,
    start_size: int = 13,
    min_size: int = 10,
) -> tuple[list[str], ImageFont.FreeTypeFont | ImageFont.ImageFont]:
    """Fit full team name via font scaling / 2-line word wrap before using team_code."""
    candidates = [team_name.strip() or "-"]
    if team_code and team_code.strip() and team_code.strip() != team_name.strip():
        candidates.append(team_code.strip())

    # Try full name single-line first down to 11px, then 2-line wrap down to min_size.
    full = candidates[0]
    for size in range(start_size, max(min_size, 10) - 1, -1):
        font = FONTS.get("segoeuib.ttf", size)
        if draw.textlength(full, font=font) <= max_width:
            return [full], font

    if max_lines >= 2:
        for size in range(min(start_size, 13), min_size - 1, -1):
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

    # If still too wide (e.g. extreme synthetic test string), use team_code if available, else truncate cleanly.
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
    height: int = 18,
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

    # Outer border
    draw.rounded_rectangle((x1, y1, x2, y2), radius=16, outline=PITCH_LINE, width=4)
    # Center line & circle
    draw.line((cx, y1, cx, y2), fill=PITCH_LINE, width=4)
    draw.ellipse((cx - 46, cy - 46, cx + 46, cy + 46), outline=PITCH_LINE, width=4)
    draw.ellipse((cx - 24, cy - 24, cx + 24, cy + 24), fill=PITCH_LINE)
    # Pentagon soccer core
    r_pent = 11
    pent_pts = [
        (
            cx + r_pent * math.cos(math.radians(-90 + 72 * i)),
            cy + r_pent * math.sin(math.radians(-90 + 72 * i)),
        )
        for i in range(5)
    ]
    draw.polygon(pent_pts, fill=BG_RIGHT)

    # Penalty boxes & goal boxes
    draw.rectangle((x1, cy - 54, x1 + 68, cy + 54), outline=PITCH_LINE, width=4)
    draw.rectangle((x1, cy - 26, x1 + 24, cy + 26), outline=PITCH_LINE, width=4)
    draw.rectangle((x2 - 68, cy - 54, x2, cy + 54), outline=PITCH_LINE, width=4)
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
    logo_size: int = 30,
    start_font: int = 12,
) -> None:
    x1, y1, x2, y2 = box
    cy = (y1 + y2) // 2
    draw = ImageDraw.Draw(img)

    bg = ROW_WIN_BG if is_winner else (ROW_LOSE_BG if is_loser else ROW_BG)
    border = ROW_WIN_BORDER if is_winner else (ROW_LOSE_BORDER if is_loser else ROW_BORDER)
    border_w = 3 if is_winner else 1
    draw.rounded_rectangle(box, radius=8, fill=bg, outline=border, width=border_w)

    logo_x = x1 + 7
    logo_y = cy - logo_size // 2

    if team is None:
        # Placeholder slot
        draw.ellipse(
            (logo_x, logo_y, logo_x + logo_size, logo_y + logo_size),
            fill=(235, 240, 229),
            outline=(198, 210, 185),
            width=1,
        )
        fnt = FONTS.get("seguisb.ttf", max(10, start_font - 1))
        text_x = logo_x + logo_size + 8
        avail = x2 - text_x - 8
        lines, used_font = fit_team_name_lines(draw, placeholder, None, avail, max_lines=2, start_size=max(10, start_font - 1), min_size=9)
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=used_font)
            th = bbox[3] - bbox[1]
            draw.text((text_x, cy - th / 2 - bbox[1]), lines[0], fill=TEXT_DIM, font=used_font)
        else:
            line_h = used_font.size + 2
            top_y = cy - line_h
            for i, ln in enumerate(lines[:2]):
                draw.text((text_x, top_y + i * line_h), ln, fill=TEXT_DIM, font=used_font)
        return

    ring = ROW_WIN_BORDER if is_winner else ((180, 190, 172) if is_loser else (188, 203, 174))
    avatar = make_circle_logo(
        team.get("logo_path"),
        str(team.get("team_name") or "-"),
        logo_size,
        dimmed=is_loser,
        border_color=ring,
    )
    paste_rgba(img, avatar, logo_x, logo_y)

    # Right-side badges: checkmark / score / WO / HOST
    right_cursor = x2 - 7
    if is_winner:
        draw_checkmark(draw, right_cursor - 9, cy, 9, ROW_WIN_BORDER)
        right_cursor -= 23

    if score_text is not None:
        score_font = FONTS.get("segoeuib.ttf", 14)
        sw = max(22, int(math.ceil(draw.textlength(score_text, font=score_font))) + 10)
        s_bg = BADGE_WO_BG if is_wo else (BADGE_GOLD_BG if is_winner else (235, 240, 230))
        s_fg = BADGE_WO_FG if is_wo else (BADGE_GOLD_FG if is_winner else (TEXT_DIM if is_loser else TEXT_DARK))
        draw.rounded_rectangle((right_cursor - sw, cy - 11, right_cursor, cy + 11), radius=6, fill=s_bg)
        draw_text_centered(draw, right_cursor - sw // 2, cy, score_text, score_font, s_fg)
        right_cursor -= sw + 5

    if is_host:
        right_cursor = draw_pill(
            draw,
            right_cursor,
            cy,
            "HOST",
            BADGE_HOST_BG if not is_loser else (216, 222, 210),
            BADGE_HOST_FG if not is_loser else TEXT_DIM,
            font_size=9,
            pad_x=5,
            height=16,
        ) - 5

    text_x = logo_x + logo_size + 8
    avail_w = max(40, right_cursor - text_x)
    text_col = TEXT_DIM if is_loser else TEXT_DARK
    lines, used_font = fit_team_name_lines(
        draw,
        str(team.get("team_name") or "-"),
        team.get("team_code"),
        avail_w,
        max_lines=2,
        start_size=start_font,
        min_size=10,
    )

    if len(lines) == 1:
        bbox = draw.textbbox((0, 0), lines[0], font=used_font)
        th = bbox[3] - bbox[1]
        draw.text((text_x, cy - th / 2 - bbox[1]), lines[0], fill=text_col, font=used_font)
    else:
        line_h = getattr(used_font, "size", 11) + 2
        total_h = line_h * len(lines)
        start_y = cy - total_h / 2
        for idx, ln in enumerate(lines[:2]):
            draw.text((text_x, start_y + idx * line_h), ln, fill=text_col, font=used_font)


def draw_match_card(
    img: Image.Image,
    box: tuple[int, int, int, int],
    slot: dict[str, Any],
    logo_size: int = 30,
    start_font: int = 12,
) -> None:
    x1, y1, x2, y2 = box
    draw_rounded_rect_with_shadow(img, box, radius=12, fill=CARD_BG, outline=CARD_BORDER, outline_w=2)
    draw = ImageDraw.Draw(img)

    slot_type = slot.get("type", "MATCH")
    label = str(slot.get("title") or slot.get("label") or "")
    header_y = y1 + 14

    lbl_font = FONTS.get("segoeuib.ttf", 11)
    draw.text((x1 + 10, y1 + 6), label, fill=TEXT_MUTED, font=lbl_font)

    if slot_type == "BYE":
        draw_pill(draw, x2 - 10, header_y, "BYE", BADGE_BYE_BG, BADGE_BYE_FG, font_size=10, pad_x=8, height=18)
        team = slot.get("advancing_team") or slot.get("team_a")
        row_box = (x1 + 8, y1 + 29, x2 - 8, y2 - 28)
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
            logo_size=logo_size + 4,
            start_font=start_font + 1,
        )
        sub_font = FONTS.get("seguisb.ttf", 10)
        draw_text_centered(draw, (x1 + x2) // 2, y2 - 14, "Langsung Babak 12 Besar", sub_font, TEXT_MUTED)
        return

    status = str(slot.get("status") or "PENDING")
    is_wo = bool(slot.get("is_walkover"))
    winner_side = slot.get("winner_side")  # "A" | "B" | None

    if is_wo:
        draw_pill(draw, x2 - 10, header_y, "WO", BADGE_WO_BG, BADGE_WO_FG, font_size=10, pad_x=7, height=18)
    elif status in ("COMPLETED", "DONE") and winner_side:
        draw_pill(draw, x2 - 10, header_y, "SELESAI", BADGE_LOLOS_BG, BADGE_LOLOS_FG, font_size=9, pad_x=6, height=17)
    elif slot.get("badge"):
        draw_pill(draw, x2 - 10, header_y, str(slot["badge"]), BADGE_HOST_BG, BADGE_HOST_FG, font_size=9, pad_x=6, height=17)

    inner_top = y1 + 26
    inner_bot = y2 - 7
    gap = 4
    row_h = (inner_bot - inner_top - gap) // 2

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
        (x1 + 8, inner_top, x2 - 8, inner_top + row_h),
        team_a,
        str(slot.get("placeholder_a") or "Menunggu pemenang"),
        score_text=score_a_txt,
        is_winner=winner_side == "A",
        is_loser=winner_side == "B",
        is_host=bool(slot.get("host_side", "A" if team_a else None) == "A" and team_a is not None),
        is_wo=is_wo,
        logo_size=logo_size,
        start_font=start_font,
    )
    draw_team_row(
        img,
        (x1 + 8, inner_top + row_h + gap, x2 - 8, inner_top + 2 * row_h + gap),
        team_b,
        str(slot.get("placeholder_b") or "Menunggu pemenang"),
        score_text=score_b_txt,
        is_winner=winner_side == "B",
        is_loser=winner_side == "A",
        is_host=bool(slot.get("host_side") == "B" and team_b is not None),
        is_wo=is_wo,
        logo_size=logo_size,
        start_font=start_font,
    )


def draw_mini_group_card(
    img: Image.Image,
    box: tuple[int, int, int, int],
    group: dict[str, Any],
) -> None:
    x1, y1, x2, y2 = box
    draw_rounded_rect_with_shadow(img, box, radius=12, fill=CARD_BG, outline=CARD_BORDER, outline_w=2)
    draw = ImageDraw.Draw(img)

    code = str(group.get("group_code") or "X")
    is_final = bool(group.get("is_final"))
    rows = group.get("rows") or []

    title_font = FONTS.get("segoeuib.ttf", 12)
    draw.text((x1 + 10, y1 + 8), f"MINI-GRUP {code}", fill=TEXT_DARK, font=title_font)

    hdr_font = FONTS.get("seguisb.ttf", 10)
    draw.text((x2 - 74, y1 + 9), "SG", fill=TEXT_MUTED, font=hdr_font)
    draw.text((x2 - 39, y1 + 9), "PT", fill=TEXT_MUTED, font=hdr_font)

    if is_final:
        draw_pill(draw, x2 - 82, y1 + 15, "FINAL", BADGE_LOLOS_BG, BADGE_LOLOS_FG, font_size=9, pad_x=5, height=15)

    inner_top = y1 + 31
    inner_bot = y2 - 8
    gap = 4
    row_h = (inner_bot - inner_top - gap * 2) // 3

    for i in range(3):
        ry1 = inner_top + i * (row_h + gap)
        ry2 = ry1 + row_h
        rcy = (ry1 + ry2) // 2
        row_box = (x1 + 8, ry1, x2 - 8, ry2)

        if i >= len(rows):
            draw.rounded_rectangle(row_box, radius=7, fill=ROW_BG, outline=ROW_BORDER, width=1)
            placeholder = str(group.get("placeholder") or f"Pemenang 12 Besar {code}{i + 1}")
            fnt = FONTS.get("seguisb.ttf", 10)
            draw.text((x1 + 18, rcy - 6), placeholder, fill=TEXT_DIM, font=fnt)
            continue

        item = rows[i]
        qualified = is_final and i < 2 and not item.get("three_way_tie")
        eliminated = is_final and i >= 2 and not item.get("three_way_tie")
        bg = ROW_WIN_BG if qualified else (ROW_LOSE_BG if eliminated else ROW_BG)
        border = ROW_WIN_BORDER if qualified else (ROW_LOSE_BORDER if eliminated else ROW_BORDER)
        draw.rounded_rectangle(row_box, radius=7, fill=bg, outline=border, width=2 if qualified else 1)

        rank_bg = BADGE_GOLD_BG if qualified else ((214, 220, 208) if eliminated else (231, 240, 222))
        rank_fg = BADGE_GOLD_FG if qualified else (TEXT_DIM if eliminated else TEXT_DARK)
        rank_cx = x1 + 21
        draw.ellipse((rank_cx - 9, rcy - 9, rank_cx + 9, rcy + 9), fill=rank_bg)
        draw_text_centered(draw, rank_cx, rcy, str(i + 1), FONTS.get("segoeuib.ttf", 10), rank_fg)

        avatar = make_circle_logo(
            item.get("logo_path"),
            str(item.get("team_name") or "-"),
            24,
            dimmed=eliminated,
            border_color=border,
        )
        paste_rgba(img, avatar, x1 + 34, rcy - 12)

        gd = int(item.get("goal_difference") or 0)
        gd_str = f"+{gd}" if gd > 0 else str(gd)
        pts_str = str(item.get("points") or 0)

        stat_font = FONTS.get("segoeuib.ttf", 11)
        col_fg = TEXT_DIM if eliminated else TEXT_DARK
        draw_text_centered(draw, x2 - 66, rcy, gd_str, FONTS.get("seguisb.ttf", 11), col_fg)
        draw.rounded_rectangle((x2 - 44, rcy - 10, x2 - 14, rcy + 10), radius=5, fill=BADGE_GOLD_BG if qualified else (234, 241, 226))
        draw_text_centered(draw, x2 - 29, rcy, pts_str, stat_font, BADGE_GOLD_FG if qualified else col_fg)

        name_x = x1 + 63
        avail_w = (x2 - 82) - name_x
        lines, used_font = fit_team_name_lines(
            draw,
            str(item.get("team_name") or "-"),
            item.get("team_code"),
            avail_w,
            max_lines=2,
            start_size=11,
            min_size=9,
        )
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=used_font)
            th = bbox[3] - bbox[1]
            draw.text((name_x, rcy - th / 2 - bbox[1]), lines[0], fill=col_fg, font=used_font)
        else:
            lh = getattr(used_font, "size", 10) + 1
            sy = rcy - (lh * len(lines)) / 2
            for li, ln in enumerate(lines[:2]):
                draw.text((name_x, sy + li * lh), ln, fill=col_fg, font=used_font)


def draw_connectors(
    img: Image.Image,
    outer_y1s: list[int],
    outer_h: int,
    r12_y1s: list[int],
    r12_h: int,
    line_color: tuple[int, int, int] = LINE_COLOR,
) -> None:
    draw = ImageDraw.Draw(img)
    w = 3

    outer_cys = [y1 + outer_h // 2 for y1 in outer_y1s]
    r12_cys = [y1 + r12_h // 2 for y1 in r12_y1s]

    # Left outer -> Left 12 Besar
    for p_idx, r_cy in enumerate(r12_cys):
        cy_top = outer_cys[p_idx * 2]
        cy_bot = outer_cys[p_idx * 2 + 1]
        draw.line((344, cy_top, 356, cy_top), fill=line_color, width=w)
        draw.line((344, cy_bot, 356, cy_bot), fill=line_color, width=w)
        draw.line((356, cy_top, 356, cy_bot), fill=line_color, width=w)
        draw.line((356, r_cy, 368, r_cy), fill=line_color, width=w)

    # Right outer -> Right 12 Besar
    for p_idx, r_cy in enumerate(r12_cys):
        cy_top = outer_cys[p_idx * 2]
        cy_bot = outer_cys[p_idx * 2 + 1]
        draw.line((1576, cy_top, 1564, cy_top), fill=line_color, width=w)
        draw.line((1576, cy_bot, 1564, cy_bot), fill=line_color, width=w)
        draw.line((1564, cy_top, 1564, cy_bot), fill=line_color, width=w)
        draw.line((1564, r_cy, 1552, r_cy), fill=line_color, width=w)

    # Left 12 Besar -> Mini-Grup X (cy = 327)
    for cy in r12_cys:
        draw.line((654, cy, 667, cy), fill=line_color, width=w)
    draw.line((667, r12_cys[0], 667, r12_cys[2]), fill=line_color, width=w)
    draw.line((667, 327, 680, 327), fill=line_color, width=w)

    # Right 12 Besar -> Mini-Grup Y (cy = 327)
    for cy in r12_cys:
        draw.line((1266, cy, 1253, cy), fill=line_color, width=w)
    draw.line((1253, r12_cys[0], 1253, r12_cys[2]), fill=line_color, width=w)
    draw.line((1253, 327, 1240, 327), fill=line_color, width=w)

    # Mini-Grup X/Y -> SF1 / SF2
    draw.line((815, 422, 815, 446), fill=line_color, width=w)
    draw.line((1105, 422, 1105, 446), fill=line_color, width=w)

    # SF1 & SF2 -> Grand Final
    draw.line((815, 576, 815, 588), fill=line_color, width=w)
    draw.line((1105, 576, 1105, 588), fill=line_color, width=w)
    draw.line((815, 588, 1105, 588), fill=line_color, width=w)
    draw.line((960, 588, 960, 600), fill=line_color, width=w)


def render_bracket(data: dict[str, Any], out_path: Path) -> None:
    custom_bg = load_custom_background(data)
    use_stadium_bg = custom_bg is not None

    if use_stadium_bg:
        img = custom_bg
        outer_y1s = [26 + i * 122 for i in range(6)]
        outer_h = 108
        outer_logo_sz = 26
        outer_font_sz = 11
        r12_y1s = [87, 331, 575]
        r12_h = 108
        r12_logo_sz = 24
        r12_font_sz = 11
        line_color = (224, 244, 214)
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
        line_color = LINE_COLOR

    draw_connectors(img, outer_y1s, outer_h, r12_y1s, r12_h, line_color=line_color)

    # Outer 24 Besar / BYE columns
    left_outer = data.get("left_outer") or []
    right_outer = data.get("right_outer") or []
    for i in range(6):
        y1 = outer_y1s[i]
        if i < len(left_outer):
            draw_match_card(img, (24, y1, 344, y1 + outer_h), left_outer[i], logo_size=outer_logo_sz, start_font=outer_font_sz)
        if i < len(right_outer):
            draw_match_card(img, (1576, y1, 1896, y1 + outer_h), right_outer[i], logo_size=outer_logo_sz, start_font=outer_font_sz)

    # 12 Besar columns
    left_12 = data.get("left_12") or []
    right_12 = data.get("right_12") or []
    for i in range(3):
        y1 = r12_y1s[i]
        if i < len(left_12):
            draw_match_card(img, (368, y1, 654, y1 + r12_h), left_12[i], logo_size=r12_logo_sz, start_font=r12_font_sz)
        if i < len(right_12):
            draw_match_card(img, (1266, y1, 1552, y1 + r12_h), right_12[i], logo_size=r12_logo_sz, start_font=r12_font_sz)

    # Mini-Grup X & Y
    mini_x = data.get("mini_group_x") or {"group_code": "X", "rows": [], "is_final": False}
    mini_y = data.get("mini_group_y") or {"group_code": "Y", "rows": [], "is_final": False}
    draw_mini_group_card(img, (680, 232, 950, 422), mini_x)
    draw_mini_group_card(img, (970, 232, 1240, 422), mini_y)

    # Semifinals
    sf1 = data.get("semifinal_1") or {"title": "SEMIFINAL 1 • BO3", "type": "MATCH", "placeholder_a": "Juara Grup X", "placeholder_b": "Runner-up Grup Y"}
    sf2 = data.get("semifinal_2") or {"title": "SEMIFINAL 2 • BO3", "type": "MATCH", "placeholder_a": "Juara Grup Y", "placeholder_b": "Runner-up Grup X"}
    draw_match_card(img, (680, 446, 950, 576), sf1, logo_size=26, start_font=11)
    draw_match_card(img, (970, 446, 1240, 576), sf2, logo_size=26, start_font=11)

    # Grand Final & Perebutan Juara 3
    grand_final = data.get("grand_final") or {"title": "GRAND FINAL • BO3 LIVE", "type": "MATCH", "placeholder_a": "Pemenang SF 1", "placeholder_b": "Pemenang SF 2"}
    third_place = data.get("third_place") or {"title": "PEREBUTAN JUARA 3 • BO3 LIVE", "type": "MATCH", "placeholder_a": "Kalah SF 1", "placeholder_b": "Kalah SF 2"}
    draw_match_card(img, (755, 600, 1165, 734), grand_final, logo_size=32, start_font=13)
    draw_match_card(img, (775, 748, 1145, 874), third_place, logo_size=28, start_font=12)

    # Champion Banner (when final is decided) or active phase status pill
    champion = data.get("champion")
    if champion:
        c_box = (755, 886, 1165, 944)
        draw_rounded_rect_with_shadow(img, c_box, radius=12, fill=(255, 243, 196), outline=ROW_WIN_BORDER, outline_w=3)
        draw = ImageDraw.Draw(img)
        draw_trophy_icon(draw, 782, 915, 26)
        draw_pill(draw, 868, 915, "JUARA 1", ROW_WIN_BORDER, (255, 255, 255), font_size=10, pad_x=7, height=19)
        avatar = make_circle_logo(
            champion.get("logo_path"),
            str(champion.get("team_name") or "-"),
            36,
            dimmed=False,
            border_color=ROW_WIN_BORDER,
        )
        paste_rgba(img, avatar, 876, 897)
        lines, fnt = fit_team_name_lines(
            draw,
            str(champion.get("team_name") or "-"),
            champion.get("team_code"),
            234,
            max_lines=2,
            start_size=14,
            min_size=11,
        )
        if len(lines) == 1:
            bbox = draw.textbbox((0, 0), lines[0], font=fnt)
            th = bbox[3] - bbox[1]
            draw.text((920, 915 - th / 2 - bbox[1]), lines[0], fill=BADGE_GOLD_FG, font=fnt)
        else:
            lh = getattr(fnt, "size", 12) + 2
            sy = 915 - lh
            for li, ln in enumerate(lines[:2]):
                draw.text((920, sy + li * lh), ln, fill=BADGE_GOLD_FG, font=fnt)
    else:
        phase_text = str(data.get("phase_label") or "OFFICIAL BRACKET • BO1 / BO3 LIVE")
        p_box = (785, 892, 1135, 936)
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle(p_box, radius=22, fill=(65, 103, 41), outline=(228, 238, 214), width=2)
        draw_text_centered(draw, 960, 914, phase_text, FONTS.get("segoeuib.ttf", 13), TEXT_WHITE)

    # Footer
    draw = ImageDraw.Draw(img)
    title_top = str(data.get("footer_title") or "AVOID CITY")
    title_sub = str(data.get("footer_subtitle") or "TOURNAMENT S1 BRACKET")
    meta_line = str(data.get("footer_meta") or "")

    draw_text_centered(draw, 960, 976, title_top, FONTS.get("segoeuib.ttf", 34), TEXT_WHITE)
    draw_text_centered(draw, 960, 1016, title_sub, FONTS.get("segoeuib.ttf", 24), TEXT_WHITE)
    if meta_line:
        draw_text_centered(draw, 960, 1051, meta_line, FONTS.get("seguisb.ttf", 17), TEXT_FOOTER_SUB)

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
