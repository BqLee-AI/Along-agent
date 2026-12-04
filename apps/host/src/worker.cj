package along_host

import std.time.MonoTime

func runWorker(call: (String, String) -> Bool, workerId: String, stopping: () -> Bool): Unit {
    // Keep ordinary phases on scheduler-core's cadence; a follow-up may have
    // a one-second validity window. Match FOLLOWUP_POLL_INTERVAL_MS for it.
    let regularInterval = 30 * Duration.second
    let followupInterval = 500 * Duration.millisecond
    let now = MonoTime.now()
    let due = now + regularInterval
    let mail = spawn { runWorkerPhases(call, workerId, stopping, ["identity-mail"], due, regularInterval) }
    let news = spawn { runWorkerPhases(call, workerId, stopping, ["news"], due, regularInterval) }
    let wechat = spawn { runWorkerPhases(call, workerId, stopping, ["bot-result-wechat"], due, regularInterval) }
    let followups = spawn {
        runWorkerPhases(call, workerId, stopping, ["followups"], now + followupInterval, followupInterval)
    }
    runWorkerPhases(call, workerId, stopping, ["cancel", "schedule", "claim", "send", "ack", "missed"],
                    due, regularInterval)
    mail.get()
    news.get()
    wechat.get()
    followups.get()
}

func runWorkerPhases(call: (String, String) -> Bool, workerId: String, stopping: () -> Bool,
                     phases: Array<String>, firstDue: MonoTime, interval: Duration): Unit {
    let stopPollInterval = 50 * Duration.millisecond
    var due = firstDue

    while (!stopping()) {
        let now = MonoTime.now()
        if (now < due) {
            sleep(min(due - now, stopPollInterval))
            continue
        }
        for (phase in phases) {
            let success = try {
                call(phase, workerId)
            } catch (_: Exception) {
                false
            }
            if (!success) { eprintln("[worker] phase failed: ${phase}") }
        }
        // A slow tick skips the elapsed slots; it never queues catch-up work.
        let finished = MonoTime.now()
        due = due + interval
        while (due <= finished) { due = due + interval }
    }
}
