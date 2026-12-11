#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
georef_restore.py — GeoTIFF 地理语义的「剥离」与「回注」

把带坐标的遥感影像交给多模态大模型处理，再把坐标原样贴回去。
几何的唯一不变量是「地理范围」：像素数可以变，分辨率可以变，四角不能变。

子命令
------
  info    打印影像的尺寸/波段/CRS/六参数/四角坐标/GeoTIFF 标签
  export  从 GeoTIFF 导出无坐标 PNG（范围不变，降到 API 可处理尺寸）
  restore 把 AI 处理后的 PNG/JPG 写回坐标，生成 GeoTIFF（不缩放像素）
  check   诊断原图与处理图的尺寸/波段差异，预判回注结果
  verify  校验两个 GeoTIFF 的地理范围是否一致（回归测试用）

依赖
----
  rasterio >= 1.3        （GDAL 的 Python 封装）

用法
----
  python georef_restore.py info    us_tampa.tif
  python georef_restore.py export  us_tampa.tif  for_ai.png --max-edge 1024
  python georef_restore.py restore us_tampa.tif  ai_result.png  restored.tif
  python georef_restore.py check   us_tampa.tif  ai_result.png
  python georef_restore.py verify  us_tampa.tif  restored.tif

  # 只导出一块子区域（例如城市核心区）；数值以负号开头时须用等号形式
  python georef_restore.py export src.tif out.png --bounds=-9215263.88,3238187.86,-9215007.88,3238443.86

  # 用 export 生成的 sidecar 元数据回注（--bounds 场景必须这样做）
  python georef_restore.py restore src.tif ai.png out.tif --meta out.png.georef.json

设计要点
--------
1. export 与 restore 使用同一套 _scaled_transform，因此四角坐标必然闭合。
2. restore 绝不重采样：AI 输出的像素逐字节写入，只改元数据。
3. 分辨率由「范围 ÷ 当前像素数」现算，天然适配模型返回了非预期尺寸的情况。
4. 不放大：源图小于目标档位时原样导出，避免无意义的插值。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import struct
import sys
import warnings

try:
    import numpy as np
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.transform import Affine
    from rasterio.windows import bounds as window_bounds
    from rasterio.windows import from_bounds as window_from_bounds
except ImportError:  # pragma: no cover
    sys.stderr.write(
        "缺少依赖。请先执行：\n"
        "    pip install rasterio numpy\n"
    )
    raise SystemExit(1)

# export 产出的 PNG 不带坐标是设计意图，屏蔽对应警告
warnings.filterwarnings("ignore", category=NotGeoreferencedWarning)

DEFAULT_MAX_EDGE = 1024

RESAMPLING_MAP = {
    "nearest": Resampling.nearest,   # 分类图 / 掩膜 / 标签，唯一正确选择
    "bilinear": Resampling.bilinear,
    "cubic": Resampling.cubic,       # DEM 常用
    "lanczos": Resampling.lanczos,   # 连续影像默认，边缘最锐
    "average": Resampling.average,   # 降采样时抗噪最好
}

PNG_PHOTOMETRIC = {1: "MINISBLACK", 2: "MINISBLACK", 3: "RGB", 4: "RGB"}


# --------------------------------------------------------------------------
# 纯 Python 的 TIFF 头文件解析（仅 info 使用，用于展示那 200 字节到底写了什么）
# --------------------------------------------------------------------------

TIFF_TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1,
                  7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8}

TIFF_TAG_NAMES = {
    256: "ImageWidth", 257: "ImageLength", 258: "BitsPerSample",
    259: "Compression", 262: "Photometric", 277: "SamplesPerPixel",
    278: "RowsPerStrip", 284: "PlanarConfig", 317: "Predictor",
    322: "TileWidth", 323: "TileLength", 339: "SampleFormat",
    33550: "ModelPixelScale", 33922: "ModelTiepoint",
    34264: "ModelTransformation", 34735: "GeoKeyDirectory",
    34736: "GeoDoubleParams", 34737: "GeoAsciiParams",
}

_WANTED_TAGS = {256, 257, 258, 259, 262, 277, 278, 284, 317, 322, 323, 339,
                33550, 33922, 34264, 34735, 34736, 34737}

GEOKEY_NAMES = {
    1024: "GTModelType", 1025: "GTRasterType", 1026: "GTCitation",
    2048: "GeographicType", 2049: "GeogCitation",
    2050: "GeogGeodeticDatum", 2054: "GeogAngularUnits",
    2057: "GeogSemiMajorAxis", 2059: "GeogInvFlattening",
    3072: "ProjectedCSType", 3073: "PCSCitation",
    3074: "Projection", 3076: "ProjLinearUnits",
    4096: "VerticalCSType",
}

UNIT_NAMES = {9001: "metre", 9002: "foot", 9003: "US survey foot",
              9101: "radian", 9102: "degree"}


def _read_tiff_tags(path: str):
    """解析 TIFF 头与第一个 IFD，返回 {tag: (type, count, raw_bytes)}。

    只做读取，不依赖 GDAL；用于把 GeoTIFF 的那几条地理标签原样摊开。
    """
    out = {}
    with open(path, "rb") as f:
        head = f.read(8)
        if len(head) < 8:
            return None
        bo = head[:2]
        if bo == b"II":
            e = "<"
        elif bo == b"MM":
            e = ">"
        else:
            return None
        if struct.unpack(e + "H", head[2:4])[0] != 42:
            return None
        ifd_off = struct.unpack(e + "I", head[4:8])[0]
        if not ifd_off:
            return None

        f.seek(ifd_off)
        n_raw = f.read(2)
        if len(n_raw) < 2:
            return None
        n = struct.unpack(e + "H", n_raw)[0]
        entries = f.read(12 * n)
        if len(entries) < 12 * n:
            return None

        for i in range(n):
            base = i * 12
            tag, typ, cnt = struct.unpack(e + "HHI", entries[base:base + 8])
            if tag not in _WANTED_TAGS:
                continue
            raw = entries[base + 8:base + 12]
            size = TIFF_TYPE_SIZE.get(typ, 1) * cnt
            if size <= 4:
                val = raw[:size]
            else:
                voff = struct.unpack(e + "I", raw)[0]
                back = f.tell()
                f.seek(voff)
                val = f.read(size)
                f.seek(back)
            out[tag] = (typ, cnt, val)
    return e, out


def _decode(typ: int, cnt: int, raw: bytes, endian: str):
    """按 TIFF 类型把原始字节解成 Python 值。"""
    if typ == 2:
        return raw.rstrip(b"\x00").decode("latin-1", "replace")
    fmt = {3: "H", 4: "I", 11: "f", 12: "d"}.get(typ)
    if fmt is None:
        return raw.hex()
    try:
        return list(struct.unpack(endian + str(cnt) + fmt, raw[:cnt * TIFF_TYPE_SIZE[typ]]))
    except struct.error:
        return raw.hex()


def _decode_geokeys(shorts):
    """把扁平的四元组序列还原成键值对列表。"""
    if len(shorts) < 4:
        return []
    keys = []
    nkeys = shorts[3]
    for i in range(nkeys):
        base = 4 + i * 4
        if base + 3 >= len(shorts):
            break
        kid, loc, cnt, val = shorts[base:base + 4]
        keys.append((kid, loc, cnt, val))
    return keys


def _print_geo_tags(path: str) -> None:
    """打印 GeoTIFF 的地理标签（对应文章第三节）。"""
    parsed = _read_tiff_tags(path)
    if not parsed:
        print("    GeoTIFF 标签: 非标准 TIFF，无法解析")
        return
    endian, tags = parsed
    if 33550 not in tags and 33922 not in tags and 34264 not in tags:
        print("    GeoTIFF 标签: 无（该文件不含地理语义）")
        return

    print("    GeoTIFF 标签（字节序 %s）:" % ("小端 II" if endian == "<" else "大端 MM"))

    ascii_params = None
    if 34737 in tags:
        typ, cnt, raw = tags[34737]
        ascii_params = _decode(typ, cnt, raw, endian)

    double_params = None
    if 34736 in tags:
        typ, cnt, raw = tags[34736]
        double_params = _decode(typ, cnt, raw, endian)

    if 33550 in tags:
        v = _decode(*tags[33550], endian)
        print("      33550 ModelPixelScale   = %s" % ", ".join(_fmt(x, 6) for x in v))
    if 33922 in tags:
        v = _decode(*tags[33922], endian)
        print("      33922 ModelTiepoint     = (%s)"
              % ", ".join(_fmt(x, 4) for x in v))
    if 34264 in tags:
        v = _decode(*tags[34264], endian)
        print("      34264 ModelTransform    = 4x4 矩阵（含旋转/剪切）")
        for r in range(4):
            print("              [%s]" % ", ".join(_fmt(x, 6) for x in v[r * 4:r * 4 + 4]))

    if 34735 in tags:
        typ, cnt, raw = tags[34735]
        shorts = _decode(typ, cnt, raw, endian)
        print("      34735 GeoKeyDirectory    = 版本 %d.%d.%d，共 %d 个键"
              % (shorts[0], shorts[1], shorts[2], shorts[3]))
        for kid, loc, kcnt, val in _decode_geokeys(shorts):
            name = GEOKEY_NAMES.get(kid, "Key%d" % kid)
            if loc == 0:
                shown = UNIT_NAMES.get(val, str(val))
                print("              %-5d %-20s = %s" % (kid, name, shown))
            elif loc == 34737 and ascii_params is not None:
                # 长度含结尾的 '|' 分隔符，需剥掉
                s = ascii_params[val:val + kcnt].rstrip("|")
                print("              %-5d %-20s = %r（GeoAscii @%d）" % (kid, name, s, val))
            elif loc == 34736 and double_params is not None and val < len(double_params):
                print("              %-5d %-20s = %s（GeoDouble @%d）"
                      % (kid, name, _fmt(double_params[val], 6), val))
            else:
                print("              %-5d %-20s = 引用 Tag %d 偏移 %d"
                      % (kid, name, loc, val))

    if ascii_params is not None:
        print("      34737 GeoAsciiParams     = %r" % ascii_params)



# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------

def _setup_stdout() -> None:
    """重定向到管道/文件时统一用 UTF-8，避免 Windows 默认 GBK 抛 UnicodeEncodeError。

    交互式控制台保持原生编码（Python 在 Windows 上走 WriteConsoleW，显示最正确），
    因此这里只处理非 TTY 的情况。
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            if not stream.isatty():
                stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass


def _ensure_parent(path: str) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)


def _fmt(v: float, nd: int = 6) -> str:
    return ("%." + str(nd) + "f") % v


def _parse_size(text: str) -> tuple[int, int]:
    """解析 WxH / W×H 形式的尺寸字符串。"""
    m = re.match(r"^\s*(\d+)\s*[xX\u00d7]\s*(\d+)\s*$", text)
    if not m:
        raise ValueError("--size 格式应为 WxH，例如 1024x1024")
    w, h = int(m.group(1)), int(m.group(2))
    if w < 1 or h < 1:
        raise ValueError("--size 宽高必须为正整数")
    return w, h


def _parse_bounds(text: str) -> tuple[float, float, float, float]:
    """解析 'left,bottom,right,top' 或空格分隔的四至。"""
    parts = [p for p in re.split(r"[,\s]+", text.strip()) if p]
    if len(parts) != 4:
        raise ValueError("--bounds 需要四个数：left,bottom,right,top")
    l, b, r, t = (float(p) for p in parts)
    if not (r > l and t > b):
        raise ValueError("--bounds 需满足 right > left 且 top > bottom")
    return l, b, r, t


def _scaled_transform(ref: Affine, ref_w: int, ref_h: int,
                      out_w: int, out_h: int) -> Affine:
    """按像素尺寸缩放仿射矩阵，保持同一地理覆盖范围（含旋转项）。

    新像素列 col_new 对应旧像素列 col_old = col_new · ref_w / out_w，
    故 T_new = T_old · Scale(ref_w/out_w, ref_h/out_h)。
    (0,0) 与 (out_w,out_h) 精确映射回原图的 (0,0) 与 (ref_w,ref_h)——
    这就是「范围不变」在数学上的全部内容。
    """
    return ref * Affine.scale(ref_w / float(out_w), ref_h / float(out_h))


def _corners(transform: Affine, w: int, h: int):
    """四角地理坐标：左上、右上、左下、右下。"""
    return [transform * (0, 0), transform * (w, 0),
            transform * (0, h), transform * (w, h)]


def _max_corner_deviation(ca, cb) -> float:
    """两组四角坐标的最大平面偏差（CRS 单位）。"""
    return max(max(abs(p[0] - q[0]), abs(p[1] - q[1])) for p, q in zip(ca, cb))


def _corners_lonlat(crs, transform, w, h):
    """四角转 WGS84 经纬度；非地理/投影坐标系返回 None。"""
    if crs is None:
        return None
    try:
        from rasterio.warp import transform as warp_transform
        pts = _corners(transform, w, h)
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        lon, lat = warp_transform(crs, "EPSG:4326", xs, ys)
        return list(zip(lon, lat))
    except Exception:
        return None


def _epsg_of(crs):
    if crs is None:
        return None
    try:
        return crs.to_epsg()
    except Exception:
        return None


def _describe(ds, label: str, show_tags: bool = False) -> None:
    """打印数据集几何信息。"""
    print("  [%s]" % label)
    print("    尺寸      : %d x %d (宽 x 高)" % (ds.width, ds.height))
    print("    波段/类型 : %d / %s" % (ds.count, ", ".join(ds.dtypes)))
    print("    CRS       : %s" % (ds.crs if ds.crs else "无（普通图片，仅像素坐标系）"))

    if ds.crs is None:
        print("    像素范围  : (0, 0) - (%d, %d)" % (ds.width, ds.height))
        print("    地理参考  : 无 —— 无法参与任何空间运算")
        return

    print("    六参数    : (%s, %s, %s, %s, %s, %s)" % tuple(
        _fmt(v, 6) for v in tuple(ds.transform)[:6]))
    print("    分辨率    : %s / %s (CRS 单位/px)" % (
        _fmt(ds.transform.a), _fmt(abs(ds.transform.e))))
    print("    边界      : left=%s bottom=%s right=%s top=%s" % (
        _fmt(ds.bounds.left, 4), _fmt(ds.bounds.bottom, 4),
        _fmt(ds.bounds.right, 4), _fmt(ds.bounds.top, 4)))

    ll = _corners_lonlat(ds.crs, ds.transform, ds.width, ds.height)
    if ll:
        print("    经纬度    : NW (%.6f, %.6f)  SE (%.6f, %.6f)"
              % (ll[0][0], ll[0][1], ll[3][0], ll[3][1]))

    area = ds.tags().get("AREA_OR_POINT")
    if area:
        print("    栅格类型  : AREA_OR_POINT = %s" % area)

    if show_tags:
        _print_geo_tags(ds.name)


# --------------------------------------------------------------------------
# 子命令
# --------------------------------------------------------------------------

def cmd_info(args) -> None:
    with rasterio.open(args.path) as ds:
        _describe(ds, os.path.basename(args.path), show_tags=True)


def _pick_bands(ref, bands_text):
    """决定导出哪些波段，返回 (indexes, 是否为调色板)。"""
    if bands_text:
        idx = [int(x) for x in re.split(r"[,\s]+", bands_text.strip()) if x]
        for i in idx:
            if not (1 <= i <= ref.count):
                raise ValueError("--bands 中的 %d 超出波段范围 1..%d" % (i, ref.count))
        return idx, False

    # 单波段 + 调色板：保留调色板，输出仍是"能看懂"的分类图
    if ref.count == 1:
        try:
            if ref.colormap(1):
                return [1], True
        except Exception:
            pass
        return [1], False

    # 多波段默认取前 3 个，主动丢弃 Alpha（AI 与 PNG 都不需要）
    return [1, 2, 3], False


def _stretch_to_uint8(arr):
    """按 2%–98% 分位数把各波段线性拉伸到 0..255（用于 DEM / 浮点数据的可视化）。

    注意：这会改变像素值，仅用于"给 AI 看"，回注后得到的是可视化成果而非原始测量值。
    """
    out = np.empty(arr.shape, dtype=np.uint8)
    for i in range(arr.shape[0]):
        band = arr[i].astype("float32")
        valid = band[np.isfinite(band)]
        if valid.size == 0:
            out[i] = 0
            continue
        lo, hi = np.percentile(valid, [2, 98])
        if hi <= lo:
            hi = lo + 1.0
        out[i] = np.clip((band - lo) / (hi - lo) * 255.0, 0, 255).astype(np.uint8)
    return out


def _target_size(src_w: int, src_h: int, max_edge: int, size_text: str | None):
    """确定导出目标尺寸；源图小于目标档位时不放大。"""
    if size_text:
        return _parse_size(size_text)
    longest = max(src_w, src_h)
    if longest <= max_edge:
        return src_w, src_h
    scale = max_edge / float(longest)
    return max(1, int(round(src_w * scale))), max(1, int(round(src_h * scale)))


def cmd_export(args) -> None:
    """从 GeoTIFF 导出无坐标 PNG，供 AI 处理。"""
    resampling = RESAMPLING_MAP[args.resampling]
    _ensure_parent(args.output)

    with rasterio.open(args.reference) as ref:
        # ---- 1. 确定取景窗口（整幅 或 --bounds 子区域） ----
        if args.bounds:
            l, b, r, t = _parse_bounds(args.bounds)
            win = window_from_bounds(l, b, r, t, transform=ref.transform)
            win = win.round_offsets().round_lengths()
            win = win.intersection(
                rasterio.windows.Window(0, 0, ref.width, ref.height))
            if win.width < 1 or win.height < 1:
                raise ValueError("--bounds 与影像范围无交集")
            win_transform = ref.window_transform(win)
            win_w, win_h = int(win.width), int(win.height)
            used_bounds = window_bounds(win, ref.transform)
        else:
            win = None
            win_transform = ref.transform
            win_w, win_h = ref.width, ref.height
            used_bounds = (ref.bounds.left, ref.bounds.bottom,
                           ref.bounds.right, ref.bounds.top)

        # ---- 2. 目标尺寸（不放大） ----
        out_w, out_h = _target_size(win_w, win_h, args.max_edge, args.size)
        if out_w > win_w or out_h > win_h:
            print("  [提示] 目标尺寸大于源窗口，仍按目标尺寸输出（插值放大）")

        # ---- 3. 读入并重采样（整幅覆盖，范围不变） ----
        indexes, is_palette = _pick_bands(ref, args.bands)
        data = ref.read(indexes=indexes, window=win,
                        out_shape=(len(indexes), out_h, out_w),
                        resampling=resampling)
        dtype = ref.dtypes[indexes[0] - 1]

        # PNG 只支持 uint8 / uint16；其余类型（int16 DEM、float32 反射率等）
        # 必须显式选择是否拉伸，避免静默损失精度
        if dtype not in ("uint8", "uint16"):
            if not args.stretch:
                raise ValueError(
                    "PNG 无法承载 %s 数据（仅支持 uint8 / uint16）。\n"
                    "  方案 A：加 --stretch，按 2%%–98%% 分位数线性拉伸到 8bit 供 AI 使用\n"
                    "          （像素值会被重映射，回注后是可视化成果，不是原始测量值）；\n"
                    "  方案 B：先做彩色渲染 / 晕渲，导出 RGB 影像后再走本流程。"
                    % dtype)
            data = _stretch_to_uint8(data)
            dtype = "uint8"
            print("  [提示] 已将 %s 拉伸为 uint8（2%%–98%% 分位数），像素值已重映射"
                  % ref.dtypes[indexes[0] - 1])

        # ---- 4. 概念变换：仅用于核实四角，不写入 PNG ----
        new_transform = _scaled_transform(win_transform, win_w, win_h, out_w, out_h)
        dev = _max_corner_deviation(
            _corners(win_transform, win_w, win_h),
            _corners(new_transform, out_w, out_h))

        # ---- 5. 写出无坐标 PNG ----
        kwargs = dict(driver="PNG", width=out_w, height=out_h,
                      count=len(indexes), dtype=dtype)
        kwargs["photometric"] = PNG_PHOTOMETRIC.get(len(indexes), "MINISBLACK")
        with rasterio.open(args.output, "w", **kwargs) as dst:
            dst.write(data)
            if is_palette:
                dst.write_colormap(1, ref.colormap(1))

        crs_wkt = ref.crs.to_wkt() if ref.crs else None
        src_crs = ref.crs

    # ---- 6. 核实 PNG 确实无地理参考 ----
    with rasterio.open(args.output) as chk:
        has_crs = chk.crs is not None
        png_size = (chk.width, chk.height)

    # ---- 7. 写 sidecar 元数据（--bounds 场景回注时必需） ----
    if not args.no_meta:
        meta = {
            "source": os.path.abspath(args.reference),
            "crs_wkt": crs_wkt,
            "epsg": _epsg_of(src_crs),
            "bounds": {
                "left": used_bounds[0], "bottom": used_bounds[1],
                "right": used_bounds[2], "top": used_bounds[3],
            },
            "size": {"width": out_w, "height": out_h},
            "resolution": {
                "x": (used_bounds[2] - used_bounds[0]) / out_w,
                "y": (used_bounds[3] - used_bounds[1]) / out_h,
            },
            "resampling": args.resampling,
            "created": _dt.datetime.now().isoformat(timespec="seconds"),
        }
        meta_path = args.output + ".georef.json"
        with open(meta_path, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
    else:
        meta_path = None

    # ---- 8. 可选：世界文件，供只能读 PNG 的软件使用 ----
    if args.pgw:
        sx = (used_bounds[2] - used_bounds[0]) / out_w
        sy = (used_bounds[3] - used_bounds[1]) / out_h
        lines = [
            _fmt(sx, 12), "0.0", "0.0", _fmt(-sy, 12),
            _fmt(used_bounds[0] + 0.5 * sx, 12),   # 像素中心
            _fmt(used_bounds[3] - 0.5 * sy, 12),
        ]
        pgw_path = os.path.splitext(args.output)[0] + ".pgw"
        with open(pgw_path, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
    else:
        pgw_path = None

    # ---- 9. 报告 ----
    print("  [导出概要]")
    print("    源窗口      : %d x %d px" % (win_w, win_h))
    print("    源分辨率    : %s / %s m/px" % (_fmt(win_transform.a), _fmt(abs(win_transform.e))))
    print("    导出尺寸    : %d x %d px" % (out_w, out_h))
    print("    导出分辨率  : %s / %s m/px（概念值，未写入 PNG）"
          % (_fmt(new_transform.a), _fmt(abs(new_transform.e))))
    print("    最长边缩放  : %d -> %d" % (max(win_w, win_h), max(out_w, out_h)))
    print("    范围核实    : 四角最大偏差 %.9f -> %s"
          % (dev, "一致" if dev < 1e-6 else "有偏差（请检查）"))
    print("    坐标核实    : %s"
          % ("仍有 CRS，异常！" if has_crs else "PNG 无 CRS / 无 GeoTransform，坐标已剥离"))
    print("    重采样      : %s" % args.resampling)
    if is_palette:
        print("    调色板      : 已保留（分类图请用 --resampling nearest）")
    print("  已导出: %s  (%d x %d)" % (args.output, png_size[0], png_size[1]))
    if meta_path:
        print("  元数据: %s" % meta_path)
    if pgw_path:
        print("  世界文件: %s" % pgw_path)


def _load_geometry(args, ref):
    """确定回注所用的 (bounds, crs_wkt)。

    优先 --meta（export 写出的 sidecar），否则退回参考影像的整幅范围。
    """
    if args.meta:
        with open(args.meta, "r", encoding="utf-8") as f:
            m = json.load(f)
        b = m["bounds"]
        bounds = (b["left"], b["bottom"], b["right"], b["top"])
        crs_wkt = m.get("crs_wkt")
        if crs_wkt is None and ref is not None and ref.crs:
            crs_wkt = ref.crs.to_wkt()
        return bounds, crs_wkt, "sidecar: %s" % os.path.basename(args.meta)

    if ref is None:
        raise ValueError("未提供 --meta 时，必须给出带坐标的参考 GeoTIFF")
    rb = ref.bounds
    crs_wkt = ref.crs.to_wkt() if ref.crs else None
    return (rb.left, rb.bottom, rb.right, rb.top), crs_wkt, "reference 整幅范围"


def cmd_restore(args) -> None:
    """把 AI 处理图的坐标写回，输出 GeoTIFF；像素不缩放。"""
    _ensure_parent(args.output)

    ref = rasterio.open(args.reference) if args.reference else None
    try:
        bounds, crs_wkt, geom_src = _load_geometry(args, ref)
        if crs_wkt is None:
            raise ValueError("无法确定 CRS：参考影像无坐标，且 sidecar 中也没有")

        with rasterio.open(args.image) as img:
            data = img.read()
            count, dtype = img.count, img.dtypes[0]
            w, h = img.width, img.height
            img_nodata = img.nodata

        left, bottom, right, top = bounds
        width_m, height_m = right - left, top - bottom

        # 关键：分辨率 = 范围 ÷ 当前像素数，而不是照抄原 tif
        sx = width_m / w
        sy = height_m / h
        transform = Affine(sx, 0.0, left, 0.0, -sy, top)

        # 闭环校验：新变换的四角必须与原范围完全重合
        dev = _max_corner_deviation(
            [transform * (0, 0), transform * (w, 0),
             transform * (0, h), transform * (w, h)],
            [(left, top), (right, top), (left, bottom), (right, bottom)])

        kwargs = dict(driver="GTiff", width=w, height=h, count=count,
                      dtype=dtype, crs=crs_wkt, transform=transform,
                      compress=args.compress)
        if args.tiled:
            kwargs["tiled"] = True
        if img_nodata is not None:
            kwargs["nodata"] = img_nodata

        tmp_out = args.output + ".tmp.tif"
        try:
            with rasterio.open(tmp_out, "w", **kwargs) as dst:
                dst.write(data)
                if args.overview:
                    dst.build_overviews([2, 4, 8, 16], Resampling.average)
                    dst.update_tags(ns="rio_overview", resampling="average")
            os.replace(tmp_out, args.output)
        finally:
            if os.path.exists(tmp_out):
                try:
                    os.remove(tmp_out)
                except OSError:
                    pass
    finally:
        if ref is not None:
            ref.close()

    print("  [回注概要]")
    print("    几何来源    : %s" % geom_src)
    print("    AI 图尺寸   : %d x %d（原样保留，未缩放）" % (w, h))
    print("    覆盖范围    : %s x %s m" % (_fmt(width_m, 3), _fmt(height_m, 3)))
    print("    新分辨率    : %s / %s m/px" % (_fmt(sx), _fmt(sy)))
    if abs(sx - sy) > 1e-9:
        print("    [提示] 横纵分辨率不等（%.6f vs %.6f），像元非正方形；四角仍精确对齐。"
              % (sx, sy))
    print("    四角核实    : 最大偏差 %.9f -> %s"
          % (dev, "与原始范围一致" if dev < 1e-6 else "有偏差（请检查）"))

    with rasterio.open(args.output) as out:
        _describe(out, "输出校验")
        print("    四角坐标:")
        for name, pt in zip(["左上", "右上", "左下", "右下"],
                            _corners(out.transform, out.width, out.height)):
            print("      %s  (%s, %s)" % (name, _fmt(pt[0], 4), _fmt(pt[1], 4)))
    print("  已写出 GeoTIFF: %s" % args.output)


def cmd_check(args) -> None:
    with rasterio.open(args.reference) as ref, rasterio.open(args.image) as img:
        _describe(ref, "原始 GeoTIFF")
        _describe(img, "处理后图片")
        print("")

        if img.width == ref.width and img.height == ref.height:
            print("  [结论] 尺寸一致 -> 可直接原样复用 GeoTransform，零误差。")
        else:
            kx = ref.width / float(img.width)
            ky = ref.height / float(img.height)
            print("  [结论] 尺寸不一致 -> restore 将按地理范围重算分辨率，四角仍精确对齐。")
            print("         横向像素缩放 %.4f，纵向像素缩放 %.4f" % (kx, ky))
            if abs(kx - ky) > 0.01:
                print("  [提示] 横纵缩放不一致，像元将不是正方形；四角坐标不受影响。")

        if img.count != ref.count:
            print("  [提示] 波段数不同 (%d vs %d)；回注后以处理图波段为准。"
                  % (img.count, ref.count))

        if img.crs is not None:
            print("  [提示] 处理图仍带 CRS，回注时将被参考影像的 CRS 覆盖。")

        # 预演回注后的分辨率
        sx = (ref.bounds.right - ref.bounds.left) / img.width
        sy = (ref.bounds.top - ref.bounds.bottom) / img.height
        print("  [预演] 回注后分辨率 %s / %s m/px，覆盖范围不变。"
              % (_fmt(sx), _fmt(sy)))


def cmd_verify(args) -> None:
    """校验两个 GeoTIFF 的地理范围是否一致。"""
    with rasterio.open(args.a) as a, rasterio.open(args.b) as b:
        _describe(a, "A: %s" % os.path.basename(args.a))
        _describe(b, "B: %s" % os.path.basename(args.b))

        ca = _corners(a.transform, a.width, a.height)
        cb = _corners(b.transform, b.width, b.height)
        dev = _max_corner_deviation(ca, cb)

        print("")
        print("  四角最大偏差: %.9f (CRS 单位)" % dev)
        ok = dev <= args.tolerance
        print("  判定        : %s" % ("通过，范围一致" if ok else "失败，范围不一致"))
        if not ok:
            sys.exit(2)


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="georef_restore.py",
        description="GeoTIFF 地理语义的剥离与回注（AI 图像处理桥接）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "示例:\n"
            "  georef_restore.py info    us_tampa.tif\n"
            "  georef_restore.py export  us_tampa.tif for_ai.png --max-edge 1024\n"
            "  georef_restore.py restore us_tampa.tif ai_result.png restored.tif\n"
            "  georef_restore.py verify  us_tampa.tif restored.tif\n"
            "\n"
            "注意: --bounds 的数值常以负号开头, 必须写成 --bounds=L,B,R,T 的等号形式,\n"
            "      否则会被参数解析器误判为选项。\n"
        ),
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("info", help="打印影像几何信息与 GeoTIFF 标签")
    s.add_argument("path", help="GeoTIFF 路径")
    s.set_defaults(func=cmd_info)

    s = sub.add_parser("export", help="导出无坐标 PNG，供 AI 处理")
    s.add_argument("reference", help="原始带坐标 GeoTIFF")
    s.add_argument("output", help="输出 PNG 路径")
    s.add_argument("--max-edge", type=int, default=DEFAULT_MAX_EDGE,
                   help="最长边目标像素（默认 %d）" % DEFAULT_MAX_EDGE)
    s.add_argument("--size", metavar="WxH", default=None,
                   help="精确目标尺寸，如 1024x1024；给出时优先于 --max-edge")
    s.add_argument("--resampling", choices=sorted(RESAMPLING_MAP), default="lanczos",
                   help="重采样方式（默认 lanczos；分类图用 nearest）")
    s.add_argument("--bounds", metavar="L,B,R,T", default=None,
                   help="只导出该四至范围（CRS 单位）")
    s.add_argument("--bands", metavar="1,2,3", default=None,
                   help="指定波段，默认取前 3 个；单波段自动保留调色板")
    s.add_argument("--stretch", action="store_true",
                   help="非 uint8/uint16 数据（DEM、浮点）按 2%%–98%% 拉伸为 8bit")
    s.add_argument("--pgw", action="store_true",
                   help="额外输出 .pgw 世界文件")
    s.add_argument("--no-meta", action="store_true",
                   help="不输出 .georef.json sidecar")
    s.set_defaults(func=cmd_export)

    s = sub.add_parser("restore", help="写回坐标生成 GeoTIFF（像素不缩放）")
    s.add_argument("reference", nargs="?", default=None,
                   help="原始带坐标 GeoTIFF（提供 --meta 时可省略）")
    s.add_argument("image", help="AI 处理后的 PNG/JPG")
    s.add_argument("output", help="输出 GeoTIFF 路径")
    s.add_argument("--meta", default=None,
                   help="export 生成的 .georef.json；给出时以其中范围为准")
    s.add_argument("--compress", default="lzw", help="压缩方式（默认 lzw，可设 none）")
    s.add_argument("--no-tiled", dest="tiled", action="store_false",
                   help="不使用瓦片组织")
    s.add_argument("--overview", action="store_true", help="构建金字塔（2/4/8/16）")
    s.set_defaults(func=cmd_restore, tiled=True)

    s = sub.add_parser("check", help="诊断处理图与原图的差异")
    s.add_argument("reference", help="原始带坐标 GeoTIFF")
    s.add_argument("image", help="处理后 PNG/JPG")
    s.set_defaults(func=cmd_check)

    s = sub.add_parser("verify", help="校验两个 GeoTIFF 范围是否一致")
    s.add_argument("a", help="GeoTIFF A")
    s.add_argument("b", help="GeoTIFF B")
    s.add_argument("--tolerance", type=float, default=1e-6,
                   help="允许的四角最大偏差（默认 1e-6）")
    s.set_defaults(func=cmd_verify)

    return p


def main() -> None:
    _setup_stdout()
    args = build_parser().parse_args()
    try:
        args.func(args)
    except KeyboardInterrupt:
        sys.stderr.write("\n已中断\n")
        sys.exit(130)
    except Exception as exc:
        sys.stderr.write("错误: %s\n" % exc)
        sys.exit(1)


if __name__ == "__main__":
    main()
