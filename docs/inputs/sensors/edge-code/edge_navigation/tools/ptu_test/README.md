# PTU gimbal diagnostics — `ptu_test`, `ptu_control`

CMake project 6 in `edge_navigation/` (project `ptu_test`). Two standalone tools that
drive the IQR PTU-2 gimbal through `src/hardware/ptu_driver.cpp` directly, without
`edge_navigator`. Neither has an automated caller; both are **kept on purpose** as live
hardware diagnostics (decision Q9 in `REFACTOR_PLAN.md`).

| Program | Purpose |
|---|---|
| `ptu_test` | Scripted hardware check: connect, run a movement sequence, print diagnostics. Use after gimbal repairs or to verify the serial port. |
| `ptu_control` | Interactive: arrow keys step pitch/yaw by 5°, space recenters, `+`/`-` change speed, `h` help, `q` quit. Clamped to the driver's ±60° limits. |

## Build

```bash
cd edge_navigation/tools/ptu_test
mkdir -p build && cd build
cmake ..
make -j$(nproc)
```

Needs `libmodbus-dev`, `libfmt-dev` and `nlohmann-json3-dev` (`docs/PROVISIONING.md`); not the
Unitree SDK.

## Run

```bash
./ptu_test    [serial_port]     # default /dev/pan_tilt
./ptu_control [serial_port]
```

**Stop `edge_navigator` first** (`sudo systemctl stop edge_navigator`). Inside the navigator all
PTU access is serialised by `GimbalSensor::ptu_mutex_`, but that is an in-process lock — nothing
stops a second process opening the same serial port, and two Modbus masters on one bus interleave
frames. Both tools physically move the gimbal.
