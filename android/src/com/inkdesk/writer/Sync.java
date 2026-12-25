package com.inkdesk.writer;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.json.JSONException;
import org.json.JSONObject;

/** Only the phone initiates connections. No server, credentials or raw records are exposed to WebView. */
final class Sync {
    private static final int JOB = 43762;
    private static final int MAX = 48 * 1024 * 1024;
    private static final String EMPTY = "";
    private static final char[] HEX = "0123456789abcdef".toCharArray();
    private static final Object WORK = new Object();

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("inkdesk_sync", Context.MODE_PRIVATE);
    }

    private static Network wifi(Context c) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            if (cm == null) return null;
            Network net = cm.getActiveNetwork();
            if (net == null) return null;
            NetworkCapabilities cap = cm.getNetworkCapabilities(net);
            if (cap == null || !cap.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    cap.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return null;
            return net;
        } catch (SecurityException e) {
            return null;
        }
    }

    static JSONObject state(Context c) {
        SharedPreferences p = prefs(c);
        JSONObject result = new JSONObject();
        try {
            result.put("host", p.getString("host", EMPTY))
                  .put("paired", p.getBoolean("paired", false))
                  .put("code", p.getString("code", EMPTY))
                  .put("lastSync", p.getLong("lastSync", 0))
                  .put("error", p.getString("error", EMPTY))
                  .put("wifi", wifi(c) != null);
        } catch (JSONException impossible) { throw new AssertionError(impossible); }
        return result;
    }

    static void schedule(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null) return;
        try {
            if (!prefs(c).getBoolean("paired", false)) {
                if (js.getPendingJob(JOB) != null) js.cancel(JOB);
            } else if (js.getPendingJob(JOB) == null) {
                js.schedule(new JobInfo.Builder(JOB, new ComponentName(c, SyncJob.class))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPeriodic(15 * 60 * 1000L).build());
            }
        } catch (RuntimeException ignored) {
            // Android may limit scheduled work. A manual sync must remain available.
        }
    }

    private static class Problem extends Exception {
        Problem(String text) { super(text); }
    }

    private static String address(String raw) throws Problem {
        String ip = raw == null ? EMPTY : raw.trim();
        String[] parts = ip.split("\\.", -1);
        Problem invalid = new Problem("请填写电脑显示的家庭局域网 IPv4 地址，例如 192.168.1.8");
        if (parts.length != 4) throw invalid;
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            if (!parts[i].matches("0|[1-9][0-9]{0,2}")) throw invalid;
            octets[i] = Integer.parseInt(parts[i]);
            if (octets[i] > 255) throw invalid;
        }
        if (octets[0] == 10 || (octets[0] == 192 && octets[1] == 168) ||
                (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31)) return ip;
        throw invalid;
    }

    private static String sha(byte[] bytes) throws GeneralSecurityException {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder hex = new StringBuilder(64);
        for (byte b : digest) hex.append(HEX[(b & 255) >>> 4]).append(HEX[b & 15]);
        return hex.toString();
    }

    /** One fresh TLS context per POST. Only an empty /pair request may learn a self-signed pin. */
    private static final class Peer implements X509TrustManager {
        final String expected;
        String observed;
        Peer(String pin) { expected = pin; }

        @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException {
            throw new CertificateException("No client certificate accepted");
        }

        @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
            if (chain == null || chain.length == 0) throw new CertificateException("No certificate");
            X509Certificate leaf = chain[0];
            try {
                leaf.checkValidity();
                leaf.verify(leaf.getPublicKey());
                String actual = sha(leaf.getEncoded());
                if (expected != null && !expected.equals(actual)) throw new CertificateException("Pin mismatch");
                if (observed != null && !observed.equals(actual)) throw new CertificateException("Peer changed");
                observed = actual;
            } catch (GeneralSecurityException e) {
                throw new CertificateException("Invalid InkDesk certificate", e);
            }
        }

        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }

    private static void checkActive() throws InterruptedIOException {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
    }

    private static JSONObject post(Network network, String host, String pin, String token,
                                   JSONObject payload, boolean probe) throws Exception {
        final boolean pairing = pin == null;
        if (pairing && (token != null || payload != null || probe)) throw new Problem("配对参数异常");
        if (!pairing && (!pin.matches("[a-f0-9]{64}") || token == null || !token.matches("[a-f0-9]{40}")))
            throw new Problem("配对信息已损坏，请重新配对");
        checkActive();
        URL url = new URL("https", address(host), 43762, pairing ? "/pair" : "/sync");
        Peer peer = new Peer(pin);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{peer}, null);
        // Bind this connection to the checked Wi-Fi network. No fallback to cellular or a system proxy.
        HttpsURLConnection conn = (HttpsURLConnection)network.openConnection(url, Proxy.NO_PROXY);
        try {
            conn.setSSLSocketFactory(tls.getSocketFactory());
            // The PC's certificate identifies the paired PC, independent of a DHCP address change.
            conn.setHostnameVerifier((name, session) -> {
                try {
                    return host.equals(name) && peer.observed != null &&
                            peer.observed.equals(sha(session.getPeerCertificates()[0].getEncoded()));
                } catch (Exception e) { return false; }
            });
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(pairing || probe ? 7000 : 25000);
            conn.setUseCaches(false);
            conn.setDoOutput(true);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept-Encoding", "identity");
            conn.setRequestProperty("Connection", "close");
            if (!pairing) conn.setRequestProperty("X-Ink-Token", token);
            byte[] bytes = (pairing ? "{}" : payload.toString()).getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX) throw new Problem("同步内容超过 48 MB，请先导出备份");
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = conn.getOutputStream()) {
                checkActive();
                out.write(bytes);
            }
            int status = conn.getResponseCode();
            if (status == 403) throw new Problem("电脑尚未确认或配对已解除，请在电脑上核对配对码");
            if (status == 409) throw new Problem("请先在电脑上点击「配对手机」，然后重新申请");
            if (status == 413) throw new Problem("同步内容超过 48 MB，请先导出备份");
            if (status != 200) throw new Problem("电脑未能处理同步请求（" + status + "），请检查电脑端");
            int max = pairing || probe ? 4096 : MAX + 4 * 1024 * 1024;
            if (conn.getContentLengthLong() > max) throw new Problem("电脑返回的数据过大");
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    checkActive();
                    if (data.size() + n > max) throw new Problem("电脑返回的数据过大");
                    data.write(buf, 0, n);
                }
            }
            JSONObject result = new JSONObject(data.toString("UTF-8"));
            if (pairing) {
                if (peer.observed == null) throw new Problem("未能验证电脑证书");
                result.put("pin", peer.observed);
            }
            return result;
        } finally { conn.disconnect(); }
    }

    private static void save(SharedPreferences.Editor edit) throws Problem {
        if (!edit.commit()) throw new Problem("无法保存配对信息，请检查手机剩余空间");
    }

    private static int perform(Context c, String action, String host) throws Exception {
        SharedPreferences p = prefs(c);
        if ("forget".equals(action)) {
            save(p.edit().clear());
            schedule(c);
            return 0;
        }
        boolean paired = p.getBoolean("paired", false);
        if ("host".equals(action)) {
            if (!paired) throw new Problem("请先完成配对");
            save(p.edit().putString("host", address(host)));
            return 0;
        }
        Network network = wifi(c);
        if (network == null) throw new Problem("请将手机和电脑连接到同一个家庭 Wi-Fi");
        if ("pair".equals(action)) {
            if (paired) throw new Problem("请先解除现有配对");
            String ip = address(host);
            JSONObject reply = post(network, ip, null, null, null, false);
            String pin = reply.getString("pin"), token = reply.getString("token");
            if (!token.matches("[0-9a-f]{40}")) throw new Problem("配对信息格式不正确");
            String code = sha((pin + ":" + token).getBytes(StandardCharsets.UTF_8))
                    .substring(0, 8).toUpperCase(Locale.ROOT);
            save(p.edit().clear().putString("host", ip).putString("pin", pin)
                    .putString("token", token).putString("code", code));
            return 0;
        }
        if (!"sync".equals(action) && !"confirm".equals(action)) throw new Problem("未知的同步操作");
        String ip = p.getString("host", EMPTY), token = p.getString("token", EMPTY);
        String pin = p.getString("pin", EMPTY);
        if (token.isEmpty() || pin.isEmpty()) throw new Problem("请先在电脑和手机上配对");
        // Never read or send the manuscript before *both* people-facing confirmations.
        JSONObject probe = new JSONObject().put("probe", true).put("changes", new org.json.JSONArray());
        if (!post(network, ip, pin, token, probe, true).optBoolean("approved", false))
            throw new Problem("请先在电脑上核对并确认配对码");
        if (!paired) {
            if (!"confirm".equals(action)) throw new Problem("电脑已确认，请核对两端配对码并点「已核对，同步」");
            try { Store.preparePairing(c); }
            catch (Exception e) { throw new Problem("手机书库无法准备合并，请检查存储空间后再试"); }
            save(p.edit().putBoolean("paired", true).remove("code"));
            schedule(c);
        }
        checkActive();
        JSONObject snapshot;
        try { snapshot = Store.snapshot(c); }
        catch (Exception e) { throw new Problem("无法读取手机书库，请检查本地文件"); }
        JSONObject response = post(network, ip, pin, token, snapshot, false);
        checkActive();
        int conflicts = response.getJSONArray("conflicts").length();
        if (!response.has("records") || response.getString("stamp").isEmpty()) throw new Problem("书库响应格式不正确");
        try { Store.apply(c, snapshot, response); }
        catch (Exception e) { throw new Problem("手机未能保存同步结果，请检查剩余空间后重试"); }
        save(p.edit().putLong("lastSync", System.currentTimeMillis()));
        return conflicts;
    }

    static JSONObject run(Context c, String action, String host) {
        synchronized (WORK) {
            int conflicts = 0;
            String error = EMPTY;
            try {
                conflicts = perform(c, action, host);
            } catch (Problem e) { error = e.getMessage(); }
            catch (SSLException | GeneralSecurityException e) {
                error = "无法验证电脑证书，请检查电脑地址、两端时间和配对状态";
            } catch (SocketTimeoutException e) { error = "连接超时，请检查同一 Wi-Fi 下的电脑是否已开启同步"; }
            catch (IOException e) { error = "连接失败，请检查电脑地址、家庭 Wi-Fi 和电脑的同步开关"; }
            catch (JSONException e) { error = "未收到正确的同步数据，请检查两端版本"; }
            catch (Exception e) { error = "同步未完成，请稍后重试"; }
            if (!Thread.currentThread().isInterrupted()) prefs(c).edit().putString("error", error).apply();
            JSONObject result = state(c);
            try { result.put("conflicts", conflicts); }
            catch (JSONException impossible) { throw new AssertionError(impossible); }
            return result;
        }
    }

    static void background(Context c) {
        synchronized (WORK) {
            if (!Thread.currentThread().isInterrupted() && prefs(c).getBoolean("paired", false) && wifi(c) != null)
                run(c, "sync", EMPTY);
        }
    }

    private Sync() {}
}
