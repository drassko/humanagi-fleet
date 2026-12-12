# CaptureCard

One sensor capture at one POI: the image or plot, the headline reading and its result.

- Media on top (thermal frame, visual image, spectrum, acoustic overlay — the viewer comes from the sensor descriptor), then POI name, headline value in `data-xl` or `data`, SeverityBadge, and capture time and robot.
- Sensor images are content, not UI: they keep their own palettes (for example an ironbow thermal palette) and are never tinted by theme.
- Shows a "Waiting for analysis" state with the analysis location (Robot, Platform, External worker) until results arrive.
