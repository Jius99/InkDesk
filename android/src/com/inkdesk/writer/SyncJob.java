package com.inkdesk.writer;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.os.Handler;
import android.os.Looper;

/** Android may delay or skip a periodic run, so foreground sync uses the same worker. */
public final class SyncJob extends JobService {
    private final Handler main = new Handler(Looper.getMainLooper());
    private Thread worker;

    @Override public boolean onStartJob(JobParameters params) {
        if (worker != null) return false;
        worker = new Thread(() -> {
            Thread current = Thread.currentThread();
            try {
                Sync.background(getApplicationContext());
            } finally {
                main.post(() -> {
                    if (worker == current) {
                        worker = null;
                        jobFinished(params, false);
                    }
                });
            }
        }, "InkDesk-WiFi");
        worker.start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (worker != null) worker.interrupt();
        worker = null;
        return false;
    }
}
