'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const logger = require('./utils/logger');

const SHUTDOWN_TIMEOUT_MS = 8000;

const PROCESSES = [
  { name: 'api', script: path.join(__dirname, 'api.js') },
  { name: 'worker', script: path.join(__dirname, 'worker.js') },
];

const children = new Map();
let isShuttingDown = false;
let exitCodeToUse = 0;

function terminateAll(signal = 'SIGTERM') {
  for (const [name, child] of children.entries()) {
    if (child.exitCode === null && !child.killed) {
      logger.info('Forwarding signal to child process', { name, pid: child.pid, signal });
      try {
        child.kill(signal);
      } catch (error) {
        logger.warn('Failed to signal child process', { name, error: error.message });
      }
    }
  }

  const forceTimer = setTimeout(() => {
    for (const [name, child] of children.entries()) {
      if (child.exitCode === null && !child.killed) {
        logger.error('Force killing unresponsive child process', { name, pid: child.pid });
        try {
          child.kill('SIGKILL');
        } catch (_err) {
          // Process may have exited right before SIGKILL.
        }
      }
    }
    process.exit(exitCodeToUse || 1);
  }, SHUTDOWN_TIMEOUT_MS);

  forceTimer.unref();
}

function maybeExitSupervisor() {
  const allExited = Array.from(children.values()).every((child) => child.exitCode !== null);
  if (allExited) {
    logger.info('All child processes exited', { exitCode: exitCodeToUse });
    process.exit(exitCodeToUse);
  }
}

function spawnManagedProcess({ name, script }) {
  const child = spawn(process.execPath, [script], {
    env: process.env,
    stdio: 'inherit',
  });

  children.set(name, child);
  logger.info('Spawned child process', { name, pid: child.pid, script });

  child.on('error', (error) => {
    logger.error('Child process spawn error', { name, error: error.message });
    if (!isShuttingDown) {
      isShuttingDown = true;
      exitCodeToUse = 1;
      terminateAll('SIGTERM');
    }
  });

  child.on('exit', (code, signal) => {
    logger.warn('Child process exited', { name, pid: child.pid, code, signal });

    if (!isShuttingDown) {
      // Fail-fast: if either API or Worker dies, stop the sibling so Railway restarts cleanly.
      isShuttingDown = true;
      exitCodeToUse = code && code !== 0 ? code : 1;
      logger.error('Unexpected child exit; stopping remaining processes', {
        failedProcess: name,
        exitCode: exitCodeToUse,
      });
      terminateAll('SIGTERM');
    }

    maybeExitSupervisor();
  });
}

function handleSupervisorSignal(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  exitCodeToUse = 0;
  logger.info('Supervisor received shutdown signal', { signal });
  terminateAll('SIGTERM');
  maybeExitSupervisor();
}

process.on('SIGTERM', () => handleSupervisorSignal('SIGTERM'));
process.on('SIGINT', () => handleSupervisorSignal('SIGINT'));

logger.info('Starting Tomato supervisor', { pid: process.pid, processes: PROCESSES.map((p) => p.name) });
for (const proc of PROCESSES) {
  spawnManagedProcess(proc);
}
