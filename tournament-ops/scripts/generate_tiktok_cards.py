"""Generate 9:16 (1080x1920) TikTok Team Reveal Cards for Avoid City Tournament S1."""

from collections import deque
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CANVAS_W, CANVAS_H = 1080, 1920
RING_CX, RING_CY = 540, 959
MAX_LOGO_BOX = 315

FONT_DISPLAY = str(ROOT / "fonts" / "impact.ttf")
FONT_BOLD = str(ROOT / "fonts" / "segoeuib.ttf")
FONT_SEMI = str(ROOT / "fonts" / "seguisb.ttf")


def remove_outer_bg(img: Image.Image, clear_inner_white: bool = False) -> Image.Image:
    """Remove solid black or white background via border flood-fill with soft edge feathering."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()

    # If image already has substantial transparency (>15% transparent border), keep alpha as-is.
    border_transparent = sum(1 for x in range(w) if px[x, 0][3] < 20) + sum(
        1 for x in range(w) if px[x, h - 1][3] < 20
    )
    if border_transparent > w:
        bbox = rgba.getchannel("A").getbbox()
        return rgba.crop(bbox) if bbox else rgba

    # Sample corners to decide whether outer bg is dark or light.
    corners = [px[2, 2], px[w - 3, 2], px[2, h - 3], px[w - 3, h - 3]]
    avg_lum = sum(max(r, g, b) for r, g, b, _ in corners) / 4.0
    mode = "white" if avg_lum > 180 else "black"

    def is_bg_pixel(r: int, g: int, b: int) -> bool:
        if mode == "white":
            return min(r, g, b) >= 228
        return max(r, g, b) <= 34

    visited = bytearray(w * h)
    is_bg = bytearray(w * h)
    q: deque[tuple[int, int]] = deque()

    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if not visited[idx] and is_bg_pixel(*px[x, y][:3]):
                visited[idx] = 1
                is_bg[idx] = 1
                q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if not visited[idx] and is_bg_pixel(*px[x, y][:3]):
                visited[idx] = 1
                is_bg[idx] = 1
                q.append((x, y))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not visited[nidx]:
                    visited[nidx] = 1
                    if is_bg_pixel(*px[nx, ny][:3]):
                        is_bg[nidx] = 1
                        q.append((nx, ny))

    if clear_inner_white and mode == "white":
        for y in range(h):
            for x in range(w):
                r, g, b, _ = px[x, y]
                if min(r, g, b) >= 242:
                    is_bg[y * w + x] = 1

    out = rgba.copy()
    opx = out.load()
    for y in range(h):
        for x in range(w):
            idx = y * w + x
            if is_bg[idx]:
                opx[x, y] = (0, 0, 0, 0)
                continue
            r, g, b, _ = opx[x, y]
            near_bg = any(
                0 <= x + dx < w and 0 <= y + dy < h and is_bg[(y + dy) * w + (x + dx)]
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))
            )
            if not near_bg:
                continue
            if mode == "white":
                strength = 255 - min(r, g, b)
                alpha = max(0, min(255, int(strength * 2.2)))
                opx[x, y] = (r, g, b, alpha)
            else:
                lum = max(r, g, b)
                alpha = max(0, min(255, int((lum - 18) / 140.0 * 255)))
                if alpha > 0:
                    scale = min(2.0, 255.0 / alpha)
                    opx[x, y] = (
                        min(255, int(r * scale)),
                        min(255, int(g * scale)),
                        min(255, int(b * scale)),
                        alpha,
                    )
                else:
                    opx[x, y] = (0, 0, 0, 0)

    bbox = out.getchannel("A").getbbox()
    return out.crop(bbox) if bbox else out


def draw_tracked_text(
    draw: ImageDraw.ImageDraw,
    cx: int,
    y: int,
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int, int],
    tracking: int = 6,
) -> None:
    """Draw centered uppercase text with custom letter-spacing."""
    widths = [draw.textbbox((0, 0), ch, font=font)[2] for ch in text]
    total_w = sum(widths) + tracking * max(0, len(text) - 1)
    x = cx - total_w / 2
    for i, ch in enumerate(text):
        draw.text((x, y), ch, font=font, fill=fill)
        x += widths[i] + tracking


def fit_font(draw: ImageDraw.ImageDraw, text: str, font_path: str, max_w: int, start_size: int) -> ImageFont.FreeTypeFont:
    size = start_size
    while size >= 36:
        f = ImageFont.truetype(font_path, size)
        bbox = draw.textbbox((0, 0), text, font=f)
        if (bbox[2] - bbox[0]) <= max_w:
            return f
        size -= 4
    return ImageFont.truetype(font_path, 36)


def add_shadow(layer: Image.Image, radius: int = 8, opacity: float = 0.85, offset_y: int = 3) -> Image.Image:
    alpha = layer.getchannel("A").point(lambda p: int(p * opacity))
    shadow = Image.new("RGBA", layer.size, (0, 0, 0, 255))
    shadow.putalpha(alpha)
    pad = radius * 3
    padded = Image.new("RGBA", (layer.width + pad * 2, layer.height + pad * 2), (0, 0, 0, 0))
    padded.paste(shadow, (pad, pad + offset_y))
    return padded.filter(ImageFilter.GaussianBlur(radius=radius))


def build_base_canvas() -> Image.Image:
    bg = Image.open(ROOT / "assets" / "tiktok_reveal_bg_9x16.jpg").convert("RGBA")
    bg = bg.resize((CANVAS_W, CANVAS_H), Image.Resampling.LANCZOS)

    # Slight dark radial backdrop inside inner circle so light/dark logos pop equally
    vignette = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    vd = ImageDraw.Draw(vignette)
    vd.ellipse((RING_CX - 185, RING_CY - 185, RING_CX + 185, RING_CY + 185), fill=(6, 7, 10, 175))
    # Subtle dark scrim behind bottom typography
    vd.rectangle((0, 1340, CANVAS_W, CANVAS_H), fill=(5, 6, 9, 135))
    vignette = vignette.filter(ImageFilter.GaussianBlur(radius=18))
    bg = Image.alpha_composite(bg, vignette)

    # Top header logos: Flash Peak (left) & Avoid City (right), precision center-aligned at y=128
    fp = Image.open(ROOT / "assets" / "flash_peak_logo_transparent.png").convert("RGBA")
    ac = Image.open(ROOT / "assets" / "avoid_city_logo_transparent.png").convert("RGBA")

    fp_w = 275
    fp_h = round(fp_w * (fp.height / fp.width))
    fp_resized = fp.resize((fp_w, fp_h), Image.Resampling.LANCZOS)

    ac_h = 136
    ac_w = round(ac_h * (ac.width / ac.height))
    ac_resized = ac.resize((ac_w, ac_h), Image.Resampling.LANCZOS)

    header_cy = 130
    margin_x = 68

    fp_pos = (margin_x, round(header_cy - fp_h / 2))
    ac_pos = (CANVAS_W - margin_x - ac_w, round(header_cy - ac_h / 2))

    fp_sh = add_shadow(fp_resized, radius=6, opacity=0.85, offset_y=2)
    ac_sh = add_shadow(ac_resized, radius=6, opacity=0.85, offset_y=2)
    bg.alpha_composite(fp_sh, (fp_pos[0] - 18, fp_pos[1] - 18))
    bg.alpha_composite(fp_resized, fp_pos)
    bg.alpha_composite(ac_sh, (ac_pos[0] - 18, ac_pos[1] - 18))
    bg.alpha_composite(ac_resized, ac_pos)

    # Static header typography
    txt_layer = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    td = ImageDraw.Draw(txt_layer)

    f_eyebrow = ImageFont.truetype(FONT_BOLD, 25)
    f_title = ImageFont.truetype(FONT_DISPLAY, 86)
    f_sub = ImageFont.truetype(FONT_SEMI, 22)

    draw_tracked_text(td, CANVAS_W // 2, 245, "AVOID CITY TOURNAMENT S1", f_eyebrow, (251, 191, 36, 255), tracking=8)
    title_str = "WELCOME PARTICIPANT"
    tb = td.textbbox((0, 0), title_str, font=f_title)
    tw = tb[2] - tb[0]
    td.text(((CANVAS_W - tw) / 2, 286), title_str, font=f_title, fill=(255, 255, 255, 255))

    # Thin gold accent bars flanking subtitle
    draw_tracked_text(td, CANVAS_W // 2, 392, "OFFICIAL TEAM REVEAL", f_sub, (226, 232, 240, 220), tracking=10)
    td.line((225, 405, 330, 405), fill=(251, 191, 36, 200), width=2)
    td.line((750, 405, 855, 405), fill=(251, 191, 36, 200), width=2)

    title_sh = add_shadow(txt_layer, radius=8, opacity=0.85, offset_y=4)
    bg = Image.alpha_composite(bg, title_sh.crop((24, 24, 24 + CANVAS_W, 24 + CANVAS_H)))
    bg = Image.alpha_composite(bg, txt_layer)
    return bg


def apply_circle_crop(img: Image.Image, cy_offset: int = 8, radius_ratio: float = 0.39) -> Image.Image:
    """Crop a square badge logo cleanly into a soft-feathered circular medallion."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    cx, cy = w // 2, h // 2 + cy_offset
    r = int(min(w, h) * radius_ratio)
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).ellipse((cx - r, cy - r, cx + r, cy + r), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(radius=6))
    rgba.putalpha(mask)
    return rgba.crop((cx - r - 8, cy - r - 8, cx + r + 8, cy + r + 8))


def generate_card(base: Image.Image, team: dict, total_slots: int = 24) -> Path:
    card = base.copy()
    raw_logo = Image.open(ROOT / team["logo"])
    if team.get("circle_crop", False):
        clean_logo = apply_circle_crop(raw_logo)
    else:
        clean_logo = remove_outer_bg(raw_logo, clear_inner_white=bool(team.get("clear_inner_white", False)))

    # Optional luminous light emblem medallion inside ring for pure-black logos (e.g. NOX APEX)
    light_badge = bool(team.get("light_badge", False))
    max_box = 352 if team.get("circle_crop", False) else (285 if light_badge else MAX_LOGO_BOX)
    if light_badge:
        badge = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
        bd = ImageDraw.Draw(badge)
        r = 176
        bd.ellipse(
            (RING_CX - r, RING_CY - r, RING_CX + r, RING_CY + r),
            fill=(248, 250, 252, 245),
            outline=(251, 191, 36, 220),
            width=4,
        )
        card = Image.alpha_composite(card, badge)

    # Scale proportionally inside max_box x max_box
    scale = min(max_box / clean_logo.width, max_box / clean_logo.height)
    lw = max(1, round(clean_logo.width * scale))
    lh = max(1, round(clean_logo.height * scale))
    logo_resized = clean_logo.resize((lw, lh), Image.Resampling.LANCZOS)

    lx = round(RING_CX - lw / 2)
    ly = round(RING_CY - lh / 2)

    if not light_badge:
        # Subtle warm gold ambient glow + dark drop shadow behind team logo
        alpha = logo_resized.getchannel("A")
        glow = Image.new("RGBA", logo_resized.size, (251, 191, 36, 255))
        glow.putalpha(alpha.point(lambda p: int(p * 0.35)))
        g_pad = 36
        glow_padded = Image.new("RGBA", (lw + g_pad * 2, lh + g_pad * 2), (0, 0, 0, 0))
        glow_padded.paste(glow, (g_pad, g_pad))
        glow_padded = glow_padded.filter(ImageFilter.GaussianBlur(radius=14))
        card.alpha_composite(glow_padded, (lx - g_pad, ly - g_pad))

        logo_sh = add_shadow(logo_resized, radius=8, opacity=0.9, offset_y=4)
        card.alpha_composite(logo_sh, (lx - 24, ly - 24))
    card.alpha_composite(logo_resized, (lx, ly))

    # Bottom dynamic typography (safely above y=1770 TikTok caption zone)
    ov = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)

    # Slot pill badge
    slot_text = f"TEAM #{team['slot']} / {total_slots:02d}"
    f_pill = ImageFont.truetype(FONT_BOLD, 28)
    pb = od.textbbox((0, 0), slot_text, font=f_pill)
    pw = (pb[2] - pb[0]) + 64
    ph = 52
    px0 = (CANVAS_W - pw) // 2
    py0 = 1388
    od.rounded_rectangle(
        (px0, py0, px0 + pw, py0 + ph),
        radius=26,
        fill=(24, 18, 8, 220),
        outline=(251, 191, 36, 255),
        width=3,
    )
    od.text(((CANVAS_W - (pb[2] - pb[0])) / 2, py0 + 8), slot_text, font=f_pill, fill=(251, 191, 36, 255))

    # Team Name (huge bold condensed Impact)
    team_name = team["name"].upper()
    f_team = fit_font(od, team_name, FONT_DISPLAY, max_w=920, start_size=92)
    nb = od.textbbox((0, 0), team_name, font=f_team)
    nw = nb[2] - nb[0]
    nh = nb[3] - nb[1]
    ny = 1465 + max(0, (96 - nh) // 2)
    od.text(((CANVAS_W - nw) / 2, ny), team_name, font=f_team, fill=(255, 255, 255, 255))

    # Gold divider & compact tournament facts
    od.line((260, 1595, 820, 1595), fill=(251, 191, 36, 170), width=2)

    f_info = ImageFont.truetype(FONT_BOLD, 25)
    f_sub = ImageFont.truetype(FONT_SEMI, 22)
    draw_tracked_text(od, CANVAS_W // 2, 1618, "FLASH PEAK 5V5  â€¢  PRIZEPOOL RP 300.000", f_info, (251, 191, 36, 245), tracking=3)
    draw_tracked_text(od, CANVAS_W // 2, 1656, "KICK-OFF 16 DES 2026  â€¢  GRAND FINAL 19 DES (LIVE)", f_sub, (226, 232, 240, 230), tracking=2)
    draw_tracked_text(od, CANVAS_W // 2, 1705, "@AVOIDCITYOFFICIAL  â€¢  SLOT TERBATAS 24 TIM", f_sub, (148, 163, 184, 210), tracking=3)

    ov_sh = add_shadow(ov, radius=7, opacity=0.9, offset_y=3)
    card = Image.alpha_composite(card, ov_sh.crop((21, 21, 21 + CANVAS_W, 21 + CANVAS_H)))
    card = Image.alpha_composite(card, ov)

    out_path = ROOT / "tiktok_cards" / team["output"]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    card.convert("RGB").save(out_path, format="PNG", optimize=True)
    return out_path


def main() -> None:
    teams = json.loads((ROOT / "tiktok_cards" / "teams.json").read_text(encoding="utf-8"))
    base = build_base_canvas()
    for t in teams:
        out = generate_card(base, t)
        print(f"Generated [{t['slot']}] {t['name']} -> {out}")


if __name__ == "__main__":
    main()
