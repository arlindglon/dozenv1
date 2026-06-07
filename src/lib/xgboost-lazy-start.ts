import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

let lastStartAttempt = 0;
const START_COOLDOWN = 60000; // 60 seconds between start attempts (don't slow down every request)
let isStarting = false;
let lastKnownStatus: 'running' | 'down' | 'unknown' = 'unknown';
let lastStatusCheck = 0;
const STATUS_CHECK_INTERVAL = 30000; // Only check status every 30 seconds

/**
 * Check if the XGBoost Python service is running (with caching).
 * Returns true if the service is running, false otherwise.
 */
async function isServiceRunning(): Promise<boolean> {
  const now = Date.now();

  // Use cached status if recently checked and it was running
  if (lastKnownStatus === 'running' && now - lastStatusCheck < STATUS_CHECK_INTERVAL) {
    return true;
  }

  try {
    const res = await fetch('http://localhost:3030/api/status', {
      signal: AbortSignal.timeout(1500), // Quick timeout - don't block
    });
    if (res.ok) {
      lastKnownStatus = 'running';
      lastStatusCheck = now;
      return true;
    }
  } catch {
    // Service not running
  }

  lastKnownStatus = 'down';
  lastStatusCheck = now;
  return false;
}

/**
 * Attempt to start the XGBoost Python service if it's not already running.
 * Returns true if the service is (or was already) running, false otherwise.
 * This is designed to be FAST — it won't block the main request for more than 2 seconds.
 */
export async function ensureXGBoostRunning(): Promise<boolean> {
  // Prevent concurrent start attempts
  if (isStarting) return false;

  // Quick check — is it already running?
  if (await isServiceRunning()) return true;

  // Don't try to start too frequently
  const now = Date.now();
  if (now - lastStartAttempt < START_COOLDOWN) return false;

  isStarting = true;
  lastStartAttempt = now;

  try {
    // Start the Python service in the background — don't wait for it
    execAsync(
      `nohup python3 /home/z/my-project/mini-services/xgboost-service/index.py > /tmp/xgboost-service.log 2>&1 &`,
      {
        timeout: 2000,
        cwd: '/home/z/my-project/mini-services/xgboost-service',
        shell: '/bin/bash',
      }
    );

    // Quick check — don't wait more than 3 seconds total
    for (let i = 0; i < 3; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (await isServiceRunning()) {
        console.log('[XGBoost] Service started successfully');
        isStarting = false;
        return true;
      }
    }

    console.log('[XGBoost] Service not available — will retry later');
    isStarting = false;
    return false;
  } catch (error) {
    console.error('[XGBoost] Error starting service:', error);
    isStarting = false;
    return false;
  }
}
