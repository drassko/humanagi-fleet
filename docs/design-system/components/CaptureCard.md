# CaptureCard

One sensor capture at one POI: the image or file, what it is, and when it arrived; later, its headline reading and result.

- Media on top: for an `image` capture, the image itself (`object-fit: contain` on `bg-raised`); for any other capture, a file icon, the size, and a Download link. The viewer comes from the sensor descriptor; thermal, spectrum and acoustic viewers are added when their samples exist.
- Sensor images are content, not UI: they keep their own palettes (for example an ironbow thermal palette) and are never tinted by theme.
- Below the media: the POI name ("No POI" when the robot named none), the sensor and output, and the arrival time in the site's timezone with recency ("Received 10:42 · 4 min ago").
- **Linked to a POI (F-15b):** the platform POI's name replaces the robot's text. Not linked: the robot's text, with the reason beneath it in `text-muted` ("No node in version 4 is named asset-09"); neither: "No POI".
- **Until analysis exists (F-12, before F-20):** no SeverityBadge and no headline value; the card says "Not analysed yet" in `text-muted`.
- **With analysis (F-20 onward):** the headline value in `data-xl` or `data` with its unit, and the SeverityBadge next to it; a "Waiting for analysis" state with the analysis location (Robot, Platform, External worker) until results arrive.
- No reserved status or severity colour is used until a SeverityBadge appears.

## Props

| Prop | Type | Meaning |
| --- | --- | --- |
| `media` | `{ kind: "image"; src: string; alt: string } \| { kind: "file"; href?: string; fileName: string; sizeBytes: number }` | What the top of the card shows; a file with no `href` (no link to offer) shows no Download link |
| `poi` | `string \| null` | The POI as the robot named it; `null` shows "No POI" |
| `poiName` | `string` (optional) | F-15b: the platform POI the capture is linked to; shown in place of `poi` |
| `poiNote` | `string` (optional) | F-15b: why an unlinked capture has no POI; shown under the robot's text in `text-muted`, ignored with `poiName` |
| `source` | `string` | Sensor and output, for example "Visual camera · image" |
| `receivedAt` | `string` | Already formatted in the site's timezone, with recency |
| `analysis` | `{ state: "none" }` | F-12 only; later items add the waiting and result states |

## Keyboard

- The card itself is not focusable; it holds no action of its own.
- For a file capture, the Download link is the one focusable element (Tab), activated with Enter.
- An image capture has no focusable element; its `alt` text is "{output} at {POI}", using the linked POI's name when there is one.
