# FileInput

Chooses one local file inside a **Field**: a map's point cloud and pose graph (F-13), and later captures and exports.

- The trigger looks like a secondary **Button** (`bg-raised`, `border-control`, `text-primary`, `control-md` high, the `file-up` icon) and is the label of a visually hidden native file input. Keyboard, screen readers and the browser's picker work as they do for any file input.
- Beside the trigger: the chosen file's name in data style and its size ("site-a.pcd · 3.8 MB"), or the placeholder ("No file chosen") in `text-secondary`. The input's description includes it, so a screen reader announces the choice.
- The trigger's label is a verb naming what to choose: "Choose point cloud", not "Browse".
- `accept` limits what the picker offers; it is a convenience, not a check. The page checks the file itself (a PCD header, a JSON graph) and shows a refusal as the Field's error.
- An invalid Field turns the trigger's border `status-error`, as for the other controls.
- One file per control. Choosing again replaces the file. There is no drag and drop.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `value` | `File \| null` | The chosen file |
| `onValueChange` | `(file: File \| null) => void` | |
| `accept` | `string` | The `accept` attribute: `.pcd`, `application/json` |
| `chooseLabel` | `string` | The trigger's verb; `Choose file` by default |
| `placeholder` | `string` | Shown before a choice; `No file chosen` by default |

`fileSizeText(bytes)` gives the size as shown (B, kB, MB, GB, decimal).

## Keyboard

Tab focuses the native input; its focus ring shows on the trigger. Enter or Space opens the browser's file picker.
