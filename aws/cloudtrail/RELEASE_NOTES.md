## 2026.12.18.1

**Added:** First release. `lookup_events` searches CloudTrail management-event
history across many regions in one run, by one lookup attribute plus optional
source-CIDR and errors-only filters. It groups matches by principal and user
agent with access keys, session names, a per-source-address breakdown, event
names and error codes, and records per-region coverage so a zero result shows
whether it can prove a negative.
