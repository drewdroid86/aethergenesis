import { spawn } from 'child_process';

const PORT = 3001;
const HEALTH_URL = `http://localhost:${PORT}/health`;
const TEST_TOKEN = 'test_secret';

async function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function isServerReady(): Promise<boolean> {
  try {
    const res = await fetch(HEALTH_URL);
    if (res.status === 200) {
      const data = await res.json();
      return data.status === 'ok';
    }
  } catch {
    // Ignore connection errors during startup
  }
  return false;
}

async function runTestFile(filePath: string): Promise<boolean> {
  console.log(`\n========================================`);
  console.log(`Running Test Suite: ${filePath}`);
  console.log(`========================================`);

  return new Promise((resolve) => {
    const child = spawn('node', ['--import', 'tsx', '--test', filePath], {
      stdio: 'inherit',
      env: {
        ...process.env,
        WS_TOKEN: TEST_TOKEN,
        PORT: PORT.toString(),
      }
    });

    child.on('close', (code) => {
      if (code === 0) {
        console.log(`[PASS] ${filePath}\n`);
        resolve(true);
      } else {
        console.log(`[FAIL] ${filePath} (Exit code: ${code})\n`);
        resolve(false);
      }
    });
  });
}

async function main() {
  console.log('Starting E2E Test Runner...');

  // Start Express/WebSocket Server in background
  const serverProcess = spawn('node', ['--import', 'tsx', 'server.ts'], {
    env: {
      ...process.env,
      PORT: PORT.toString(),
      NODE_ENV: 'development',
      WS_TOKEN: TEST_TOKEN,
      ALLOWED_ORIGINS: `http://localhost:3000,http://localhost:5173,http://localhost:${PORT}`,
    }
  });

  // Log server output to console in debug mode
  if (serverProcess.stdout) {
    serverProcess.stdout.on('data', (data) => {
      const msg = data.toString().trim();
      if (process.env.DEBUG_SERVER) {
        console.log(`[SERVER] ${msg}`);
      }
    });
  }

  if (serverProcess.stderr) {
    serverProcess.stderr.on('data', (data) => {
      console.error(`[SERVER-ERROR] ${data.toString().trim()}`);
    });
  }

  // Poll server health with timeout of 15 seconds
  let ready = false;
  for (let i = 0; i < 15; i++) {
    ready = await isServerReady();
    if (ready) break;
    await delay(1000);
  }

  if (!ready) {
    console.error('Error: Server failed to start or respond to health checks in time.');
    serverProcess.kill('SIGTERM');
    process.exit(1);
  }

  console.log('Server is online. Executing E2E test suites...');

  const testFiles = [
    'scripts/e2e/f1_presets.test.ts',
    'scripts/e2e/f2_ui_modes.test.ts',
    'scripts/e2e/f3_galaxy.test.ts',
    'scripts/e2e/f4_comet.test.ts',
    'scripts/e2e/f5_nbody_rekey.test.ts',
    'scripts/e2e/f6_audit_fixes.test.ts',
    'scripts/e2e/f7_mobile_nav.test.ts',
    'scripts/e2e/f8_mobile_topcluster.test.ts',
    'scripts/e2e/f9_rekey_paths.test.ts',
    'scripts/e2e/f10_mobile_layout.test.ts',
    'scripts/e2e/f11_hud_toggle.test.ts',
    'scripts/e2e/f12_radar_math.test.ts',
    'scripts/e2e/f13_nbody_substeps.test.ts',
    'scripts/e2e/f14_spawn_actionlog.test.ts',
    'scripts/e2e/f15_audit_med_m1_m3.test.ts',
    'scripts/e2e/f16_stellar_time.test.ts',
    'scripts/e2e/f17_stellar_appearance.test.ts',
    'scripts/e2e/f18_destruction.test.ts',
    'scripts/e2e/f18_camera_matrix_aspect.test.ts',
    'scripts/e2e/f18_shockwave_pause.test.ts',
    'scripts/e2e/f18_touch_tier_cap.test.ts',
    'scripts/e2e/f19_deep_audit_p0.test.ts',
    'scripts/e2e/f20_phase_visibility_latch.test.ts',
    'scripts/e2e/f22_offscreen_light_redgiant_bounds.test.ts',
    'scripts/e2e/f23_paused_opacity_remnant_sync.test.ts',
    'scripts/e2e/f24_comet_paused_vel.test.ts',
    'scripts/e2e/f24_planet_astro_slots.test.ts',
    'scripts/e2e/f25_planet_buffer_switch.test.ts',
    'scripts/e2e/f26_planet_queue_post_ms.test.ts',
    'scripts/e2e/f27_inspect_gemini_stale.test.ts',
    'scripts/e2e/f27_phone_selected_panels.test.ts',
    'scripts/e2e/f27_planetary_nebula_hud_label.test.ts',
    'scripts/e2e/f28_md_bottomhud_row.test.ts',
    'scripts/e2e/f28_scrub_pointercancel.test.ts',
    'scripts/e2e/f29_nbody_substep_and_guards.test.ts',
    'scripts/e2e/f29_websocket_optional_token.test.ts',
    'scripts/e2e/f30_keyscrub_sync_birthage.test.ts',
    'scripts/e2e/f31_nbody_drop_timescale.test.ts',
    'scripts/e2e/f32_unified_clocks.test.ts',
    'scripts/e2e/f33_blackhole_reachability.test.ts',
  ];

  let allPassed = true;
  for (const file of testFiles) {
    const success = await runTestFile(file);
    if (!success) {
      allPassed = false;
    }
  }

  // Graceful shutdown of the server
  console.log('Cleaning up server process...');
  serverProcess.kill('SIGTERM');

  await delay(1000); // Wait for socket cleanup

  if (allPassed) {
    console.log('========================================');
    console.log('ALL E2E TEST SUITES PASSED SUCCESSFULLY');
    console.log('========================================');
    process.exit(0);
  } else {
    console.log('========================================');
    console.log('SOME E2E TEST SUITES FAILED');
    console.log('========================================');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled runner error:', err);
  process.exit(1);
});
