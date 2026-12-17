package local.personalagent.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.PersistableBundle
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal val fcmToken = Regex("[A-Za-z0-9_:-]{20,1024}")

/** True asks Android to retry. A successful refresh only replaces a previous opt-in on the same Mac. */
internal suspend fun refreshPushToken(device: DeviceAccess, current: () -> DeviceAccess?, token: suspend () -> String,
    replace: suspend (String) -> Int): Boolean {
    if (current() != device) return false
    val latest = token()
    if (current() != device || !fcmToken.matches(latest)) return false
    val status = replace(latest)
    return current() == device && (status == 408 || status == 429 || status in 500..599)
}

class PushTokenRefresh : JobService() {
    private var active: Job? = null

    @Suppress("DEPRECATION") // The worker uses FCM HTTP v1 registration tokens.
    override fun onStartJob(params: JobParameters): Boolean {
        val device = pushDevice()?.takeIf { it.deviceId == params.extras.getString("deviceId") } ?: return false
        if (FirebaseApp.getApps(this).isEmpty()) return false
        active = CoroutineScope(Dispatchers.Main).launch {
            val retry = try {
                refreshPushToken(device, ::pushDevice, {
                    withContext(Dispatchers.IO) { Tasks.await(FirebaseMessaging.getInstance().token, 20, TimeUnit.SECONDS) }
                }) { latest ->
                    val headers = mapOf("authorization" to "Bearer ${device.token}", "content-type" to "application/json")
                    val body = JSONObject().put("kind", "fcm").put("token", latest).toString().toByteArray()
                    NativeLink.of(this@PushTokenRefresh).request("POST", "/api/notifications/refresh", body, headers,
                        timeout = 15_000, connectWait = 15_000, sendIf = { pushDevice() == device }).status
                }
            } catch (cancelled: CancellationException) { throw cancelled }
              catch (_: LinkException) { true }
              catch (_: ExecutionException) { true }
              catch (_: TimeoutException) { true }
              catch (_: InterruptedException) { true }
            active = null
            jobFinished(params, retry && pushDevice() == device)
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        active?.cancel()
        active = null
        return pushDevice()?.deviceId?.let { it == params.extras.getString("deviceId") } == true
    }

    companion object {
        private const val jobId = 8210

        fun schedule(context: Context, deviceId: String) {
            val extras = PersistableBundle().apply { putString("deviceId", deviceId) }
            val job = JobInfo.Builder(jobId, ComponentName(context, PushTokenRefresh::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).setExtras(extras).build()
            context.getSystemService(JobScheduler::class.java).schedule(job)
        }

        fun cancel(context: Context) { context.getSystemService(JobScheduler::class.java).cancel(jobId) }
    }
}
