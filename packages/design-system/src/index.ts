/** @humanagi/design-system: the console's components (F-01, ADR-0038). Import the theme from "@humanagi/design-system/theme.css". */
export { Button, type ButtonProps } from "./components/Button";
export { Checkbox, type CheckboxProps } from "./components/Checkbox";
export { Combobox, type ComboboxProps } from "./components/Combobox";
export { ConfirmDialog, type ConfirmDialogProps } from "./components/ConfirmDialog";
export { DataTable, type Column, type DataTableProps } from "./components/DataTable";
export { Dialog, type DialogProps } from "./components/Dialog";
export { EmptyState, type EmptyStateProps } from "./components/EmptyState";
export {
  CaptureCard,
  formatBytes,
  type CaptureCardProps,
  type CaptureMedia,
} from "./components/CaptureCard";
export { Field, type FieldProps } from "./components/Field";
export { FileInput, fileSizeText, type FileInputProps } from "./components/FileInput";
export {
  FieldContext,
  useFieldControl,
  type FieldContextValue,
  type FieldControlProps,
} from "./components/FieldContext";
export { Icon, type IconProps } from "./components/Icon";
export { KpiTile, type KpiTileProps } from "./components/KpiTile";
export {
  classVar,
  mapPathStyle,
  parseColour,
  readMapColours,
  robotMarker,
  type MapColours,
  type MarkerRing,
  type MarkerState,
  type Rgba,
  type RobotMarkerStyle,
} from "./components/map-markers";
export { MapMarkerSwatch, type MapMarkerSwatchProps } from "./components/MapMarkerSwatch";
export {
  MapZoneSwatch,
  type MapZoneKind,
  type MapZoneSwatchProps,
} from "./components/MapZoneSwatch";
export { Menu, type MenuItem, type MenuProps } from "./components/Menu";
export { Notice, type NoticeProps } from "./components/Notice";
export { PoiDiamond, type PoiDiamondProps, type PoiState } from "./components/PoiDiamond";
export { PoiProgress, type PoiProgressProps, type PoiProgressRow } from "./components/PoiProgress";
export { ProgressBar, type ProgressBarProps } from "./components/ProgressBar";
export {
  StatusTimeline,
  type StatusTimelineProps,
  type TimelineEntry,
  type TimelineLane,
  type TimelineMark,
  type TimelineSpan,
  type TimelineTick,
} from "./components/StatusTimeline";
export { TimeSlider, type TimeSliderProps } from "./components/TimeSlider";
export { RobotCard, type RobotCardAlert, type RobotCardProps } from "./components/RobotCard";
export { robotModelImage } from "./assets/robots";
export { SecretField, type SecretFieldProps } from "./components/SecretField";
export { Select, type Option, type SelectProps } from "./components/Select";
export { SeverityBadge, type Severity, type SeverityBadgeProps } from "./components/SeverityBadge";
export { SideNav, type NavItem, type SideNavProps } from "./components/SideNav";
export { StatusChip, type RobotStatus, type StatusChipProps } from "./components/StatusChip";
export { STOP_HINT, StopButton, type StopButtonProps } from "./components/StopButton";
export { Tabs, type TabsProps } from "./components/Tabs";
export { Tag, type AccountState, type TagProps } from "./components/Tag";
export { batteryBand, signalBars, Telemetry, type TelemetryProps } from "./components/Telemetry";
export { TextInput, type TextInputProps } from "./components/TextInput";
export { Tooltip, type TooltipProps } from "./components/Tooltip";
export { TopBar, type TopBarProps } from "./components/TopBar";
export { mapMarkerErrorRing, mapMarkerTone, mapZoneTone } from "./reserved/tones";
