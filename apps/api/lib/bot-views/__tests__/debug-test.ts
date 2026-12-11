import { USER_A, fakeStore, runRow, approvalRow } from "./fake-store.js";
import { getApprovalsInbox } from "@/lib/bot-views/inbox.js";

const RUN = "55555555-5555-4555-8555-555555555555";
const BATCH = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const QUERY = { limit: 20 };

async function test() {
  console.log("USER_A:", USER_A);
  
  const { store } = fakeStore({
    runs: [runRow({ id: RUN })],
    approvals: [
      approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN, batch_id: BATCH }),
      approvalRow({ id: "22222222-2222-4222-8222-222222222222", run_id: RUN, batch_id: BATCH }),
      approvalRow({ id: "33333333-3333-4333-8333-333333333333", run_id: RUN, batch_id: null }),
    ],
  });

  console.log("store object:", typeof store);
  console.log("store methods:", Object.keys(store));
  
  const approvals = await store.listUserPendingApprovals(USER_A, 500);
  console.log("Approvals from store:", approvals.length);
  console.log("Approvals:", JSON.stringify(approvals, null, 2));
  
  const inbox = await getApprovalsInbox(USER_A, QUERY, store, NOW);
  console.log("Inbox entries:", inbox.entries.length);
  console.log("Inbox:", JSON.stringify(inbox, null, 2));
}

test().catch(console.error);
