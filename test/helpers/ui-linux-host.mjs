// The UI transcript fixtures exercise a supported solve host with an isolated service.
import './network-guard.mjs';
import os from 'node:os';
os.platform = () => 'linux';
