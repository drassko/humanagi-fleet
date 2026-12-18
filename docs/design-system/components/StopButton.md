# StopButton

Sends a software stop request to one robot; always shows the honest hint underneath.

- The platform Stop is **not** an emergency stop. The hint text is part of the component and may not be removed: "Sends a stop request. Not an emergency stop — use the robot's E-stop for safety."
- Label names the robot: "Stop Q-07".
- Requires press-and-hold (600 ms) or a confirm step; never a single unmodified keyboard key.
- Uses `status-error` for the 2px border and icon, a 14% tint fill, `text-primary` label, `control-lg` height.
- Placed apart from Pause/Resume, at the end of the command bar.
- **Hold** (F-10): pointer or Enter/Space held for 600 ms; a 4px `status-error` bar fills along the bottom while held, and releasing early sends nothing. A click or a single key press does nothing. The hold time is announced with the button.
- **Effect line** (F-10): under the hint, what the robot will do, from the effect it declares: "Q-07 will hold an error until someone resets it."
- **Outcome area** (F-10): under the effect line, the latest stop request's outcome as the server records it ("Sent · waiting for Q-07", "Stopped · Q-07 holds an error until someone resets it", "Not confirmed: Q-07 did not receive the stop") with its command ID. Retrying the same command and sending a new stop are separate buttons with different words.
- Stop stays enabled whenever the person may command the robot, even while it is offline: the request waits until it expires.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `robotName` | `string` | "Stop Q-07" |
| `onStop` | `() => void` | Called once per completed hold |
| `holdMs` | `number` | 600 by default |
| `effectLine` | `string` | From the declared effect |
| `outcome` | `ReactNode` | The latest stop request's outcome |

## Keyboard

Tab focuses the button. Hold Enter or Space for 600 ms to send; releasing earlier, or moving focus away, cancels.
