#! /usr/bin/env python3
"""Headless single-shot capture for Optris cameras via libirimager direct binding.

Grabs a few frames (to let the first flag/NUC cycle settle), then writes:
  - snap_palette.png : false-color palette image (what a human looks at)
  - snap_thermal.png : 16-bit grayscale of raw thermal counts (for archiving)
and prints the center-pixel and mean temperature in degC.

Usage:  python3 snap_headless.py [config.xml] [warmup_frames]
        (defaults: ./generic.xml, 20 warmup frames)
"""
import sys
import ctypes as ct
from ctypes.util import find_library
import numpy as np
import cv2


class EvoIRFrameMetadata(ct.Structure):
    _fields_ = [("counter", ct.c_uint),
                ("counterHW", ct.c_uint),
                ("timestamp", ct.c_longlong),
                ("timestampMedia", ct.c_longlong),
                ("flagState", ct.c_int),
                ("tempChip", ct.c_float),
                ("tempFlag", ct.c_float),
                ("tempBox", ct.c_float)]


def raw_to_celsius(raw):
    # standard libirimager encoding (1-decimal range): degC = raw/10 - 100
    return raw / 10.0 - 100.0


def main():
    xml = (sys.argv[1] if len(sys.argv) > 1 else "./generic.xml").encode()
    warmup = int(sys.argv[2]) if len(sys.argv) > 2 else 500

    lib = find_library("irdirectsdk")
    if lib is None:
        sys.exit("could not find libirdirectsdk - is libirimager installed and on the linker path?")
    libir = ct.cdll.LoadLibrary(lib)

    ret = libir.evo_irimager_usb_init(xml, b"", b"")
    if ret != 0:
        sys.exit(f"init failed ({ret}) - check config path, calibration files, and permissions")

    serial = ct.c_ulong()
    libir.evo_irimager_get_serial(ct.byref(serial))
    print(f"serial: {serial.value}")

    tw, th = ct.c_int(), ct.c_int()
    pw, ph = ct.c_int(), ct.c_int()
    libir.evo_irimager_get_thermal_image_size(ct.byref(tw), ct.byref(th))
    libir.evo_irimager_get_palette_image_size(ct.byref(pw), ct.byref(ph))
    print(f"thermal: {tw.value}x{th.value}   palette: {pw.value}x{ph.value}")

    thermal = np.zeros(tw.value * th.value, dtype=np.uint16)
    palette = np.zeros(pw.value * ph.value * 3, dtype=np.uint8)
    tptr = thermal.ctypes.data_as(ct.POINTER(ct.c_ushort))
    pptr = palette.ctypes.data_as(ct.POINTER(ct.c_ubyte))
    meta = EvoIRFrameMetadata()

    def grab():
        return libir.evo_irimager_get_thermal_palette_image_metadata(
            tw, th, tptr, pw, ph, pptr, ct.byref(meta))

    # Force one NUC (flag) cycle on demand. The config's autoflag mininterval is
    # 15s, so a short snap would otherwise never get a flag and shows residual
    # fixed-pattern noise. Trigger it, then grab frames long enough for the
    # shutter to close and reopen (mechanical cycle is well under ~2s).
    libir.evo_irimager_trigger_shutter_flag()
    for _ in range(80):          # ~2.5s: let the shutter close/reopen
        grab()

    # Now capture corrected frames; keep the last valid one.
    got = False
    for _ in range(max(warmup, 1)):
        ret = grab()
        if ret != 0:
            print('error on evo_irimager_get_thermal_palette_image ' + str(ret))
            continue
        got = True

    if not got:
        libir.evo_irimager_terminate()
        sys.exit("no valid frame received")

    t = thermal.reshape(th.value, tw.value)

    # Full per-pixel temperature field in degC. THIS is the "temperature array".
    c = raw_to_celsius(t.astype(np.float32))

    hy, hx = np.unravel_index(int(np.argmax(c)), c.shape)   # hottest pixel location
    print(f"min: {c.min():.1f}  mean: {c.mean():.1f}  max: {c.max():.1f} degC")
    print(f"center: {c[th.value // 2, tw.value // 2]:.1f} degC   "
          f"hotspot: {c.max():.1f} degC at (x={hx}, y={hy})")
    print(f"chip: {meta.tempChip:.1f}  flag: {meta.tempFlag:.1f}  box: {meta.tempBox:.1f}  "
          f"frame#: {meta.counter}  flagState: {meta.flagState}")

    # Example "detection zone": stats over a rectangular ROI (x0,y0,x1,y1).
    # There is no built-in zone feature; you just slice the array yourself.
    x0, y0, x1, y1 = tw.value // 4, th.value // 4, 3 * tw.value // 4, 3 * th.value // 4
    zone = c[y0:y1, x0:x1]
    print(f"zone[{x0}:{x1},{y0}:{y1}]  max: {zone.max():.1f}  mean: {zone.mean():.1f} degC")

    # viewable image: min-max stretch raw counts to 0-255, then apply a colormap
    norm = cv2.normalize(t, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)
    cv2.imwrite("snap_thermal_view.png", cv2.applyColorMap(norm, cv2.COLORMAP_INFERNO))
    print("wrote snap_thermal_view.png")

    libir.evo_irimager_terminate()


if __name__ == "__main__":
    main()
