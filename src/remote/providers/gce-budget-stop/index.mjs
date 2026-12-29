// The deployable entry point (Cloud Run functions, gen2, Eventarc on the budget's
// Pub/Sub topic). The target is fixed at deploy time by environment variables,
// never by the message:
//   TRACEGATE_GCE_PROJECT, TRACEGATE_GCE_ZONE, TRACEGATE_GCE_INSTANCE
//   TRACEGATE_GCE_DISABLED_KEY   optional (default tracegate-remote-disabled)
import functions from '@google-cloud/functions-framework';
import { budgetStop, DEFAULT_DISABLED_KEY } from './handler.mjs';

const target = {
  project: process.env.TRACEGATE_GCE_PROJECT, zone: process.env.TRACEGATE_GCE_ZONE, instance: process.env.TRACEGATE_GCE_INSTANCE,
  disabledKey: process.env.TRACEGATE_GCE_DISABLED_KEY || DEFAULT_DISABLED_KEY,
};
functions.cloudEvent('budgetStop', async (event) => { await budgetStop(event.data?.message, target); });
