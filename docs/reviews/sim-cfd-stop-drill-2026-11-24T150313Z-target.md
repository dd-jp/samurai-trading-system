# Saxo SIM CFD resting-stop drill, 2026-11-24

Refs #1400 #1916 #1914 #2107. Mode: target. Verdict: **PASSED**.

Gateway https://gateway.saxobank.com/sim/openapi, Saxo trial account (EUR). Run 2026-11-24T15:03:13.431Z to 2026-11-24T15:20:45.025Z. Full record: sim-cfd-stop-drill-2026-11-24T150313Z-target.json.

A passing record is the evidence doc 66 ruling (c) asks for before `CFD_RESTING_STOP_VERIFIED` is set for paper. SIM is a trial account: order handling carries to live, tariffs and entitlements do not.

| Symbol | Asset type | Outcome | Reason | Entry fill | Stop placed | Stop at rest | Stop amended to | Stop trigger | Stop fill |
|---|---|---|---|---|---|---|---|---|---|
| AAPL:xnas | CfdOnStock | passed | - | 352.93 | 388.04 | Working | - | - | - |
| ISF:xlon | CfdOnEtf | passed | - | 1023 | 1127.8 | Working | - | - | - |
| RR:xlon long | CfdOnStock | passed | - | 1315.2 | 1184 | Working | - | - | - |

- AAPL:xnas: target 5042033222 FinalFill at 352.58
- AAPL:xnas: sibling 5042033223 gone before the drill cancelled anything: yes (activity: Placed, Cancelled, Cancelled)
- ISF:xlon: target 5042033344 FinalFill at 1023.6
- ISF:xlon: sibling 5042033345 gone before the drill cancelled anything: yes (activity: Placed, Cancelled, Cancelled)
- RR:xlon: target 5042033372 FinalFill at 1311.8
- RR:xlon: sibling 5042033373 gone before the drill cancelled anything: yes (activity: Placed, Cancelled, Cancelled)
- Flat before (2026-11-24T15:03:13.688Z): 0 net positions, 0 open orders
- Flat after (2026-11-24T15:20:44.850Z): 0 net positions, 0 open orders
- Cleanup: 0 orders cancelled, 0 positions flattened, 0 errors
