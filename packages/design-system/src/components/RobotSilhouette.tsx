/**
 * A neutral robot silhouette for RobotCard's media panel while robot-model
 * images await Unitree's permission (input 11; RobotCard.md). Drawn in
 * currentColor, so it follows the theme; decorative.
 */
export function RobotSilhouette() {
  return (
    <svg
      viewBox="0 0 120 72"
      className="h-20 w-auto"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {/* Body, head and four legs of a generic legged robot. */}
      <rect x="22" y="20" width="70" height="20" rx="8" />
      <rect x="88" y="14" width="22" height="14" rx="5" />
      <rect x="28" y="38" width="7" height="30" rx="3.5" />
      <rect x="42" y="38" width="7" height="30" rx="3.5" />
      <rect x="68" y="38" width="7" height="30" rx="3.5" />
      <rect x="82" y="38" width="7" height="30" rx="3.5" />
    </svg>
  );
}
