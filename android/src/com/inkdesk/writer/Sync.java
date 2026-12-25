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
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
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

    private static boolean isLanTransport(NetworkCapabilities cap) {
        return cap != null && !cap.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                (cap.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                 cap.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET));
    }

    @SuppressWarnings("deprecation")
    private static Network lanNetwork(Context c) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            if (cm == null) return null;
            Network active = cm.getActiveNetwork();
            if (active != null && isLanTransport(cm.getNetworkCapabilities(active))) return active;
            Network[] all = cm.getAllNetworks();
            if (all == null) return null;
            for (Network net : all) {
                if (isLanTransport(cm.getNetworkCapabilities(net))) return net;
            }
            return null;
        } catch (SecurityException e) {
            return null;
        }
    }

    @SuppressWarnings("deprecation")
    private static boolean hasVpn(Context c) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            if (cm == null) return false;
            Network active = cm.getActiveNetwork();
            NetworkCapabilities cap = active != null ? cm.getNetworkCapabilities(active) : null;
            if (cap != null && cap.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
            Network[] all = cm.getAllNetworks();
            if (all == null) return false;
            for (Network net : all) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(net);
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
            }
            return false;
        } catch (SecurityException e) {
            return false;
        }
    }

    private static boolean isPrivateIpv4(byte[] raw) {
        if (raw == null || raw.length != 4) return false;
        int a = raw[0] & 255, b = raw[1] & 255;
        return a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31);
    }

    private static int ipv4ToInt(String ip) {
        String[] parts = ip.split("\\.", -1);
        int value = 0;
        for (int i = 0; i < 4; i++) value = (value << 8) | Integer.parseInt(parts[i]);
        return value;
    }

    private static boolean isIgnoredInterface(String rawName) {
        if (rawName == null || rawName.isEmpty()) return true;
        String name = rawName.toLowerCase(Locale.ROOT);
        return name.equals("lo") ||
                name.startsWith("tun") || name.startsWith("tap") || name.startsWith("ppp") ||
                name.startsWith("wg") || name.startsWith("ipsec") ||
                name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp") ||
                name.startsWith("wwan") || name.startsWith("seth") || name.startsWith("clat") ||
                name.startsWith("v4-") || name.startsWith("dummy") || name.startsWith("sit") ||
                name.startsWith("gre") || name.startsWith("ip6") || name.startsWith("radio");
    }

    private static boolean isHotspotOrTetherName(String rawName) {
        if (rawName == null) return false;
        String name = rawName.toLowerCase(Locale.ROOT);
        return name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap") ||
                name.startsWith("rndis") || name.startsWith("usb") || name.startsWith("ncm") ||
                name.startsWith("br") || name.startsWith("tether") || name.startsWith("p2p") ||
                (!name.equals("wlan0") && name.startsWith("wlan"));
    }

    private static List<NetworkInterface> localInterfaces() {
        List<NetworkInterface> list = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> all = NetworkInterface.getNetworkInterfaces();
            if (all == null) return list;
            while (all.hasMoreElements()) {
                NetworkInterface nif = all.nextElement();
                if (!nif.isUp() || nif.isLoopback() || nif.isPointToPoint()) continue;
                if (isIgnoredInterface(nif.getName())) continue;
                for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                    InetAddress addr = ia.getAddress();
                    if (addr instanceof Inet4Address && isPrivateIpv4(addr.getAddress())) {
                        list.add(nif);
                        break;
                    }
                }
            }
        } catch (Exception ignored) {
            // Some Android builds may restrict interface enumeration.
        }
        return list;
    }

    private static String matchedLocalInterface(String targetIp) {
        int target = ipv4ToInt(targetIp);
        for (NetworkInterface nif : localInterfaces()) {
            for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                InetAddress addr = ia.getAddress();
                if (!(addr instanceof Inet4Address)) continue;
                byte[] raw = addr.getAddress();
                if (!isPrivateIpv4(raw)) continue;
                int prefix = ia.getNetworkPrefixLength();
                if (prefix <= 0 || prefix > 32) continue;
                int mask = prefix == 32 ? -1 : (~0 << (32 - prefix));
                int local = ((raw[0] & 255) << 24) | ((raw[1] & 255) << 16) |
                            ((raw[2] & 255) << 8) | (raw[3] & 255);
                if ((local & mask) == (target & mask)) return nif.getName();
            }
        }
        return null;
    }

    private static boolean hasLocalNetwork(Context c) {
        return lanNetwork(c) != null || !localInterfaces().isEmpty();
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
                  .put("wifi", hasLocalNetwork(c))
                  .put("vpn", hasVpn(c));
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
        // Prefer the underlying Wi-Fi/Ethernet network when bound, or direct local routing for hotspots / VPN LAN bypass.
        HttpsURLConnection conn = (HttpsURLConnection)(network != null
                ? network.openConnection(url, Proxy.NO_PROXY)
                : url.openConnection(Proxy.NO_PROXY));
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

    private static final class Reply {
        final JSONObject body;
        final Network network;
        Reply(JSONObject body, Network network) {
            this.body = body;
            this.network = network;
        }
    }

    private static boolean isRetryableTransportError(Exception e) {
        if (e instanceof SSLException) return false;
        if (e instanceof SocketTimeoutException) return true;
        if (e instanceof InterruptedIOException) return false;
        return e instanceof IOException;
    }

    private static Reply postSmart(Context c, String host, String pin, String token,
                                   JSONObject payload, boolean probe) throws Exception {
        String ip = address(host);
        Network lan = lanNetwork(c);
        String matched = matchedLocalInterface(ip);
        boolean preferDirect = lan == null || isHotspotOrTetherName(matched);
        Network first = preferDirect ? null : lan;
        Network second = preferDirect ? lan : null;
        try {
            return new Reply(post(first, ip, pin, token, payload, probe), first);
        } catch (Exception err) {
            if (first == second || (!isRetryableTransportError(err) && !(first != null && err instanceof SecurityException)))
                throw err;
            checkActive();
            return new Reply(post(second, ip, pin, token, payload, probe), second);
        }
    }

    private static String brief(Throwable e) {
        String text = e.getMessage();
        if (text == null || text.trim().isEmpty()) return e.getClass().getSimpleName();
        text = text.replaceAll("\\s+", " ").trim();
        return text.length() > 80 ? text.substring(0, 80) : text;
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
        if ("pair".equals(action)) {
            if (paired) throw new Problem("请先解除现有配对");
            String ip = address(host);
            JSONObject reply = postSmart(c, ip, null, null, null, false).body;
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
        Reply checked = postSmart(c, ip, pin, token, probe, true);
        if (!checked.body.optBoolean("approved", false))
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
        JSONObject response = post(checked.network, ip, pin, token, snapshot, false);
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
                error = "无法验证电脑证书（" + brief(e) + "），请检查电脑地址、两端时间和配对状态";
            } catch (SocketTimeoutException e) {
                if (!hasLocalNetwork(c)) error = "连接超时，请确认手机和电脑在同一个 Wi-Fi 或手机热点下";
                else if (hasVpn(c)) error = "连接超时；检测到手机开启了代理/VPN，请在代理中开启「绕过局域网」或将拾墨加入白名单后重试";
                else error = "连接超时，请检查同一 Wi-Fi / 热点下的电脑是否已开启同步，以及电脑防火墙是否放行";
            } catch (IOException e) {
                String detail = brief(e);
                if (!hasLocalNetwork(c)) error = "连接失败（" + detail + "），请确认手机和电脑在同一个 Wi-Fi 或手机热点下";
                else if (hasVpn(c)) error = "连接失败（" + detail + "）；检测到手机开启了代理/VPN，请在代理中开启「绕过局域网」或将拾墨加入白名单后重试";
                else error = "连接失败（" + detail + "），请检查电脑地址、Wi-Fi / 热点和电脑的同步开关";
            } catch (JSONException e) { error = "未收到正确的同步数据，请检查两端版本"; }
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
            if (!Thread.currentThread().isInterrupted() && prefs(c).getBoolean("paired", false) && hasLocalNetwork(c))
                run(c, "sync", EMPTY);
        }
    }

    private Sync() {}
}
