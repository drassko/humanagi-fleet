// Headless single-shot capture for Optris cameras via the libirimager direct
// binding. Warms the stream up, forces a flag/NUC, then writes an interop set
// for third-party analysis pipelines:
//   snap_thermal_C.tiff - float32, each pixel = temperature in degC (source of truth)
//   snap_thermal.json   - acquisition + summary metadata (sidecar)
//   snap_thumb.jpg      - SDK-palette preview, downscaled (quick-look only)
// No display required.
//
// usage: ./snap_headless <xml configuration file> [warmup_frames]

#include <iostream>
#include <fstream>
#include <vector>
#include <algorithm>
#include <cstdlib>
#include <ctime>
#include <opencv2/opencv.hpp>

#include "libirimager/direct_binding.h"

static inline double raw_to_celsius(double raw) { return raw / 10.0 - 100.0; }

int main(int argc, char* argv[])
{
  if (argc < 2 || argc > 3)
  {
    std::cout << "usage: " << argv[0] << " <xml configuration file> [warmup_frames]" << std::endl;
    return -1;
  }
  const int warmup = (argc == 3) ? std::atoi(argv[2]) : 500;

  if (::evo_irimager_usb_init(argv[1], 0, 0) != 0)
  {
    std::cerr << "init failed - check config path, calibration files, and permissions" << std::endl;
    return -1;
  }

  unsigned long serial = 0;
  ::evo_irimager_get_serial(&serial);
  std::cout << "serial: " << serial << std::endl;

  int t_w, t_h, p_w, p_h;
  if (::evo_irimager_get_thermal_image_size(&t_w, &t_h) != 0 ||
      ::evo_irimager_get_palette_image_size(&p_w, &p_h) != 0)
  {
    std::cerr << "could not query image sizes" << std::endl;
    ::evo_irimager_terminate();
    return -1;
  }
  std::cout << "thermal: " << t_w << "x" << t_h << "   palette: " << p_w << "x" << p_h << std::endl;

  // Radiation parameters. Set explicitly so the JSON records the true values in
  // effect. Tune emissivity (~0.9 for oxidized steel) for the kiln later.
  // NOTE: if the build errors on the call below, your installed header's arity
  // differs - drop kAmbientC for the 2-arg form; the recorded values stay honest.
  const float kEmissivity     = 1.0f;
  const float kTransmissivity = 1.0f;
  const float kAmbientC       = -999.0f;   // sentinel: use camera-internal ambient
  ::evo_irimager_set_radiation_parameters(kEmissivity, kTransmissivity, kAmbientC);

  std::vector<unsigned short> thermal(t_w * t_h);
  std::vector<unsigned char>  palette(p_w * p_h * 3);   // SDK palette (RGB), used for the thumbnail
  EvoIRFrameMetadata meta;

  auto grab = [&]() {
    return ::evo_irimager_get_thermal_palette_image_metadata(
        t_w, t_h, thermal.data(), p_w, p_h, palette.data(), &meta);
  };

  // Force one NUC (flag) and let the shutter close/reopen, then warm the stream
  // up so cold-start corner non-uniformity converges (same reason 500 frames
  // are used in the Python version).
  ::evo_irimager_trigger_shutter_flag();
  for (int i = 0; i < 80; ++i) grab();

  bool got = false;
  for (int i = 0; i < std::max(warmup, 1); ++i)
  {
    int err = grab();
    if (err != 0) { std::cerr << "error on get_thermal_palette_image: " << err << std::endl; continue; }
    got = true;
  }
  if (!got) { std::cerr << "no valid frame received" << std::endl; ::evo_irimager_terminate(); return -1; }

  // Wrap the raw thermal buffer as a 16-bit Mat (no copy). temp[C] = raw/10 - 100.
  cv::Mat t16(t_h, t_w, CV_16UC1, thermal.data());

  double rawMin, rawMax;
  cv::Point minLoc, maxLoc;
  cv::minMaxLoc(t16, &rawMin, &rawMax, &minLoc, &maxLoc);

  const double tmin    = raw_to_celsius(rawMin);
  const double tmax    = raw_to_celsius(rawMax);
  const double tmean   = raw_to_celsius(cv::mean(t16)[0]);
  const double tcenter = raw_to_celsius(t16.at<unsigned short>(t_h / 2, t_w / 2));

  // Example "detection zone": stats over a rectangular ROI. No built-in zone
  // feature - just take a sub-Mat and reduce it yourself.
  cv::Rect roi(t_w / 4, t_h / 4, t_w / 2, t_h / 2);
  double zRawMin, zRawMax;
  cv::minMaxLoc(t16(roi), &zRawMin, &zRawMax);
  const double zmax  = raw_to_celsius(zRawMax);
  const double zmean = raw_to_celsius(cv::mean(t16(roi))[0]);

  std::cout << "min: " << tmin << "  mean: " << tmean << "  max: " << tmax << " degC" << std::endl;
  std::cout << "center: " << tcenter << " degC   hotspot: " << tmax
            << " degC at (x=" << maxLoc.x << ", y=" << maxLoc.y << ")" << std::endl;
  std::cout << "chip: " << meta.tempChip << "  flag: " << meta.tempFlag << "  box: " << meta.tempBox
            << "  frame#: " << meta.counter << "  flagState: " << meta.flagState << std::endl;
  std::cout << "zone " << roi << "  max: " << zmax << "  mean: " << zmean << " degC" << std::endl;

  // Thumbnail: reuse the SDK's own palette image (its visualization pipeline),
  // already filled by grab(). Palette width includes stride-4 padding
  // (p_w >= t_w), so crop to the thermal width. The SDK palette buffer is RGB,
  // so swap to BGR for imwrite. Preview/quick-look only, not an analysis input.
  cv::Mat pal(p_h, p_w, CV_8UC3, palette.data());
  cv::Mat pal_bgr;
  cv::cvtColor(pal(cv::Rect(0, 0, t_w, t_h)), pal_bgr, cv::COLOR_RGB2BGR);
  const int thumb_w = 160;
  const int thumb_h = thumb_w * t_h / t_w;
  cv::Mat thumb;
  cv::resize(pal_bgr, thumb, cv::Size(thumb_w, thumb_h), 0, 0, cv::INTER_AREA);
  cv::imwrite("snap_thumb.jpg", thumb);

  // Radiometric source of truth: 32-bit float TIFF, every pixel IS the
  // temperature in degC (raw*0.1 - 100). Reload with
  // cv2.imread(path, IMREAD_UNCHANGED), ImageJ, tifffile, MATLAB - no decode.
  cv::Mat celsius;
  t16.convertTo(celsius, CV_32F, 0.1, -100.0);
  cv::imwrite("snap_thermal_C.tiff", celsius);

  // JSON sidecar: acquisition parameters + summary stats. Hand-written, no dep.
  char ts[32];
  std::time_t now = std::time(nullptr);
  std::strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%SZ", std::gmtime(&now));

  std::ofstream js("snap_thermal.json");
  js << "{\n"
     << "  \"timestamp_utc\": \"" << ts << "\",\n"
     << "  \"camera\": \"Optris\",\n"
     << "  \"serial\": " << serial << ",\n"
     << "  \"units\": \"degC\",\n"
     << "  \"width\": " << t_w << ",\n"
     << "  \"height\": " << t_h << ",\n"
     << "  \"emissivity\": " << kEmissivity << ",\n"
     << "  \"transmissivity\": " << kTransmissivity << ",\n";
  js << "  \"ambient_temp_C\": ";
  if (kAmbientC <= -998.0f) js << "null"; else js << kAmbientC;
  js << ",\n"
     << "  \"frame_counter\": " << meta.counter << ",\n"
     << "  \"chip_C\": " << meta.tempChip << ",\n"
     << "  \"flag_C\": " << meta.tempFlag << ",\n"
     << "  \"box_C\": " << meta.tempBox << ",\n"
     << "  \"flag_state\": " << meta.flagState << ",\n"
     << "  \"min_C\": " << tmin << ",\n"
     << "  \"mean_C\": " << tmean << ",\n"
     << "  \"max_C\": " << tmax << ",\n"
     << "  \"center_C\": " << tcenter << ",\n"
     << "  \"hotspot_C\": " << tmax << ",\n"
     << "  \"hotspot_x\": " << maxLoc.x << ",\n"
     << "  \"hotspot_y\": " << maxLoc.y << ",\n"
     << "  \"tiff_file\": \"snap_thermal_C.tiff\",\n"
     << "  \"thumb_file\": \"snap_thumb.jpg\"\n"
     << "}\n";
  js.close();

  std::cout << "wrote snap_thermal_C.tiff, snap_thermal.json, snap_thumb.jpg" << std::endl;

  ::evo_irimager_terminate();
  return 0;
}
