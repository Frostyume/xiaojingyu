// Preloaded only in the supervised DSH Web process. An abrupt parent exit
// (including a supervisor kill) must not orphan a listener with owner access.
if (!process.connected || !process.channel) process.exit(1);
process.once('disconnect', () => process.exit(0));
process.channel.unref();
