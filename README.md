# Projects

Software, data and embedded-systems projects by Toluwani Oyebode, grouped by kind of work. Every folder has its own README with setup steps and results.

## Software engineering

[Six complete local applications →](Software-Engineering/README.md)

| Project | Focus |
| --- | --- |
| [Applyboard](Software-Engineering/applyboard/) | Job application pipeline, versioned edits and follow-ups |
| [LedgerLens](Software-Engineering/ledgerlens/) | Exact-money expense analytics, budgets and validated CSV imports |
| [Stockroom](Software-Engineering/stockroom/) | Transactional inventory, idempotent reservations and fulfillment |
| [SignalDesk](Software-Engineering/signaldesk/) | Local document search with explainable BM25 ranking |
| [Pitchside](Software-Engineering/pitchside/) | Football event analytics, passing networks and shot maps |
| [QueueCraft](Software-Engineering/queuecraft/) | Persistent background jobs, retries and crash-safe leases |

Each one has a working UI, demo data, an API guide, tests and local setup instructions.

## Interactive web

[Three simulations that run in the browser →](Interactive-Web/README.md)

<table>
  <tr>
    <td width="33%"><a href="Interactive-Web/fluid-lab/"><img src="Interactive-Web/assets/fluid-lab.png" alt="Fluid Lab: colourful dye swirling in a simulated fluid"></a></td>
    <td width="33%"><a href="Interactive-Web/circuit-sandbox/"><img src="Interactive-Web/assets/circuit-sandbox.png" alt="Circuit Sandbox: a bridge rectifier lighting an LED"></a></td>
    <td width="33%"><a href="Interactive-Web/terrain-forge/"><img src="Interactive-Web/assets/terrain-forge.png" alt="Terrain Forge: an eroded 3D island"></a></td>
  </tr>
  <tr>
    <td><a href="Interactive-Web/fluid-lab/"><b>Fluid Lab</b></a><br>GPU Navier–Stokes solver in WebGL2 shaders</td>
    <td><a href="Interactive-Web/circuit-sandbox/"><b>Circuit Sandbox</b></a><br>Circuit editor with a nodal-analysis solver and oscilloscope</td>
    <td><a href="Interactive-Web/terrain-forge/"><b>Terrain Forge</b></a><br>Fractal terrain with hydraulic erosion in 3D</td>
  </tr>
</table>

## Data, AI and ML

[Three end-to-end ML projects and an earlier notebook →](Data-and-ML/README.md)

| Project | Focus |
| --- | --- |
| [Churn Intelligence](Data-and-ML/churn-intelligence/) | Model comparison, calibration and a profit-based retention decision |
| [Demand Forecasting Lab](Data-and-ML/demand-forecasting-lab/) | Leakage-safe rolling backtests, promotions and prediction intervals |
| [Ticket Triage NLP](Data-and-ML/ticket-triage-nlp/) | Unseen-phrasing evaluation, confidence routing and similar-ticket search |
| [Stock Market Predictor](Data-and-ML/stock-market-predictor/) | LSTM and XGBoost notebook on S&P 500 prices, 2014 to 2017 |

Each of the three ML projects reproduces from one command, ships its real results and figures, and states its own limitations.

## Hardware and IoT

[Fourteen embedded systems →](Hardware-and-IoT/README.md)

| Area | Projects |
| --- | --- |
| Solar and energy | [Dual Axis Solar Tracker](Hardware-and-IoT/ESP32/Dual%20Axis%20Solar%20Tracker/), [Smart Home Energy Management](Hardware-and-IoT/ESP32/Smart%20Home%20Energy%20Management%20System/), [Smart Hybrid IoT Energy Management](Hardware-and-IoT/ESP32/Smart%20Hybrid%20IOT%20energy%20management%20System/), [Load Demand Response](Hardware-and-IoT/ESP32/Load%20Demand%20Response%20System/), [Solar Egg Incubator](Hardware-and-IoT/ESP32/Solar%20Powered%20Egg%20Incubator/), [Solar Irrigation](Hardware-and-IoT/ESP32/Solar%20Powered%20Irrigation%20System/) |
| Access, security and payments | [Fingerprint and RFID Attendance](Hardware-and-IoT/ESP32/Fingerprint%20and%20RFID%20Card%20Attendance%20System/), [Motion Detection and Alarm Mesh](Hardware-and-IoT/ESP32/Motion%20Detection%20and%20Alarm%20Mesh%20System/), [NFC Card Payment](Hardware-and-IoT/ESP32/NFC%20Card%20Payment%20System/), [Solar Camera with Intrusion Detection](Hardware-and-IoT/RASPBERRY/Solar%20Powered%20Camera%20with%20Selective%20Area%20Intrusion%20Detection/) |
| Monitoring and control | [Predictive Maintenance for an Industrial Motor](Hardware-and-IoT/ESP32/Predictive%20Maintenance%20System%20for%20Industrial%20Motor/), [Smart Posture Corrector](Hardware-and-IoT/ESP32/Smart%20Posture%20Corrector/), [Robotic Car with PID Control](Hardware-and-IoT/ESP32/Smart%20Robotic%20Car%20With%20PID%20control/), [Water Level Monitor and Control](Hardware-and-IoT/NODEMCU/Water%20Level%20Monitor%20and%20Control/) |

## Sports analytics

[Football analysis from video and from event data →](Sports-Analytics/README.md)

- [Project R.O.D.R.I.](Sports-Analytics/Project-R.O.D.R.I./) is a local video application with player tracking, identity review and next-action modelling.
- [Pitchside](Software-Engineering/pitchside/) analyses event data with passing networks and shot maps.

## Repository map

```
Software-Engineering/   six web applications with tests and a shared verify script
Interactive-Web/        three browser simulations (fluid, circuits, terrain)
Data-and-ML/            ML projects and the stock-market notebook
Hardware-and-IoT/       ESP32, NodeMCU and Raspberry Pi projects
Sports-Analytics/       football video analysis (R.O.D.R.I.)
.github/workflows/      CI for each section
```

## About the code

The Software-Engineering applications, the Interactive-Web simulations and the three ML projects were built with AI assistance. The applications and ML projects use fictional or synthetic data, so their numbers show that the methods work, not how they would perform on real customers, sales or tickets. The test suites and experiments were run to verify them. The stock notebook, the hardware projects and Project R.O.D.R.I. are separate, earlier work.
