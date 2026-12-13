const { setTimeout: sleep } = require('node:timers/promises');

const endpoint =
  'https://cobuddy-customer-api-avinash-gshhhhfbdrf2dab4.indiasouthcentral-01.azurewebsites.net/health/ready';

async function ready() {
  for (let attempt = 1; attempt <= 15; attempt++) {
    try {
      const res = await fetch(endpoint, {
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
        cache: 'no-store',
      });
      if (res.ok) {
        const { success, data } = await res.json();
        if (success && data?.status === 'ok' && data.database === 'connected' && data.redis === 'connected') {
          console.log('Customer API, database and Redis are ready.');
          return;
        }
      }
      console.warn(`Readiness attempt ${attempt} returned HTTP ${res.status} without a ready result.`);
    } catch {
      console.warn(`Readiness attempt ${attempt} did not return a valid response.`);
    }
    if (attempt < 15) await sleep(12000);
  }
  throw new Error('Customer API did not become ready after deployment.');
}

ready().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
