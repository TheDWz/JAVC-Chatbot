package io.github.thedwz.javcchatbot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

/**
 * A foreground service that runs while a reply does (JavcPlugin.keepAlive). It does nothing itself: having it is what stops Android from
 * freezing the app, or closing its connection, when the user switches apps or locks the phone. Android shows its notification after about
 * 10 seconds, so a short reply shows none.
 */
public class ReplyService extends Service {

    private static final String CHANNEL = "replies";
    private PowerManager.WakeLock awake;

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationChannel channel = new NotificationChannel(CHANNEL, getString(R.string.reply_channel), NotificationManager.IMPORTANCE_LOW); // no sound
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        Intent open = new Intent(this, MainActivity.class);
        Notification note = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(getString(R.string.reply_running))
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setOngoing(true)
            .build();
        try {
            ServiceCompat.startForeground(this, 1, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } catch (IllegalStateException e) { // the user left the app in the moment since it was started, and Android refuses it now
            stopSelf();
            return;
        }
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "javc:reply");
        awake.acquire(60 * 60_000L); // let go in onDestroy; the limit is for a reply that never ends
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_NOT_STICKY; // if Android closes the app, the reply is gone too
    }

    /** Android 15 allows such a service 6 hours a day, and crashes an app that goes on. */
    @Override
    public void onTimeout(int startId, int fgsType) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (awake != null && awake.isHeld()) awake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
