/**
 * Cloudflare Scheduled Worker template for Healthiva daily lifecycle & retention jobs.
 * Deployment is deferred until Cloudflare account/Wrangler credentials are configured.
 */

export interface Env {
  HEALTHIVA_BASE_URL: string;
  CRON_SECRET: string;
}

export default {
  async scheduled(_controller: { cron: string }, env: Env): Promise<void> {
    const baseUrl = env.HEALTHIVA_BASE_URL.replace(/\/$/, '');
    const headers = {
      Authorization: `Bearer ${env.CRON_SECRET}`,
      'Content-Type': 'application/json',
    };

    const endpoints = [
      '/api/cron/patient-lifecycle',
      '/api/cron/patient-import-retention',
      '/api/cron/appointment-no-show',
    ];

    for (const path of endpoints) {
      const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers });
      if (!res.ok) {
        throw new Error(`Scheduled cron ${path} failed with HTTP ${res.status}`);
      }
    }
  },
};
