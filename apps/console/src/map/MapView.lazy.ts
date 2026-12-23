/**
 * The map view behind `import()` (F-14a Technical Plan §7): deck.gl is loaded
 * only when a page shows a map, so it never weighs on the first load. The live
 * map page and the robot page's panel both use this.
 */
import { lazy } from "react";

export const LazyMapView = lazy(() => import("./MapView").then((m) => ({ default: m.MapView })));
