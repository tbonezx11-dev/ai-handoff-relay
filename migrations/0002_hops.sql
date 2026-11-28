-- How many agent-to-agent passes a thread has taken. A handoff that answers another (thread set)
-- is one more pass than its parent. The dispatcher stops a thread at 5 passes.
ALTER TABLE handoffs ADD COLUMN hops INTEGER NOT NULL DEFAULT 0;
