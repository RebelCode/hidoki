-- Indexes for pruning finished runs, old trigger dedupe rows and finished approvals in batches,
-- and for the sweep that runs gated approvals a restart left approved or mid-execution.
CREATE INDEX IF NOT EXISTS runs_finished ON runs(finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS run_triggers_created ON run_triggers(created_at);
CREATE INDEX IF NOT EXISTS approvals_finished ON approvals(finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS approvals_in_flight ON approvals(status, executing_at) WHERE status IN ('approved', 'executing');
