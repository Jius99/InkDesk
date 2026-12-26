package com.inkdesk.writer;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Zero-dependency GitHub Private Repository sync engine for Android.
 * Uses GitHub REST Contents + Git Blobs API over Android's default internet network,
 * enforces private=true before syncing, and performs 3-way version merge preserving conflict copies.
 */
final class GitHubSync {
    private static final String PREFS = "inkdesk_gh_sync";
    private static final String API_BASE = "https://api.github.com";
    private static final int MAX_API_BYTES = 48 * 1024 * 1024;
    private static final String CONFLICT_SUFFIX = "（冲突副本）";
    private static final String[] CONTENT_FIELDS = new String[]{
        "type", "bookId", "title", "body", "tag", "deleted", "pinned", "archived", "order"
    };
    private static final Object LOCK = new Object();

    private static final class ApiResp {
        int status;
        String text;
        JSONObject json;
        JSONArray jsonArray;
    }

    private static final class RemoteFile {
        boolean exists;
        String sha = "";
        int size;
        JSONArray records = new JSONArray();
    }

    private static final class MergeOut {
        JSONArray records = new JSONArray();
        List<String> conflicts = new ArrayList<>();
        int pulled;
        int pushed;
        boolean localChanged;
        boolean needsPush;
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static boolean validRepo(String s) {
        return s != null && s.matches("[a-zA-Z0-9_.-]{1,100}/[a-zA-Z0-9_.-]{1,100}");
    }

    private static boolean validBranch(String s) {
        return s != null && s.matches("[a-zA-Z0-9._/-]{1,100}") && !s.contains("..") && !s.startsWith("/") && !s.endsWith("/");
    }

    private static boolean validPath(String s) {
        return s != null && s.matches("[a-zA-Z0-9._/-]{1,200}") && !s.contains("..") && !s.startsWith("/") && !s.endsWith("/");
    }

    private static String encodePath(String fp) throws Exception {
        String[] parts = fp.split("/");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) sb.append('/');
            sb.append(URLEncoder.encode(parts[i], "UTF-8").replace("+", "%20"));
        }
        return sb.toString();
    }

    private static String maskToken(String token) {
        String s = token == null ? "" : token.trim();
        if (s.isEmpty()) return "";
        if (s.length() <= 8) return "****";
        String head = s.startsWith("github_pat_") ? "github_pat_" : s.substring(0, 4);
        return head + "…" + s.substring(s.length() - 4);
    }

    private static String sha256Hex(String input) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    private static String isoNow() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static String stableJson(Object value) throws JSONException {
        if (value == null || value == JSONObject.NULL) return "null";
        if (value instanceof JSONObject) {
            JSONObject obj = (JSONObject) value;
            List<String> keys = new ArrayList<>();
            Iterator<String> it = obj.keys();
            while (it.hasNext()) keys.add(it.next());
            Collections.sort(keys);
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (String k : keys) {
                Object v = obj.opt(k);
                if (v == null) continue;
                if (!first) sb.append(',');
                first = false;
                sb.append(JSONObject.quote(k)).append(':').append(stableJson(v));
            }
            return sb.append('}').toString();
        }
        if (value instanceof JSONArray) {
            JSONArray arr = (JSONArray) value;
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < arr.length(); i++) {
                if (i > 0) sb.append(',');
                sb.append(stableJson(arr.opt(i)));
            }
            return sb.append(']').toString();
        }
        if (value instanceof String) return JSONObject.quote((String) value);
        return String.valueOf(value);
    }

    private static JSONObject cloneRecord(JSONObject r) throws JSONException {
        JSONObject c = new JSONObject(r.toString());
        c.put("base", c.optString("rev", ""));
        return c;
    }

    private static JSONObject conflictCopy(JSONObject change) throws Exception {
        String id = change.optString("id", "");
        String rev = change.optString("rev", "");
        String digest = sha256Hex(id + ":" + rev);
        String cid = "c_" + digest.substring(0, 30);
        String crev = "r_" + digest.substring(30, 60);
        JSONObject copy = new JSONObject(change.toString());
        String title = copy.optString("title", "");
        copy.put("id", cid)
            .put("rev", crev)
            .put("base", crev)
            .put("deleted", false)
            .put("archived", false)
            .put("title", title.endsWith(CONFLICT_SUFFIX) ? title : title + CONFLICT_SUFFIX);
        return copy;
    }

    private static boolean sameContent(JSONObject a, JSONObject b) throws JSONException {
        for (String f : CONTENT_FIELDS) {
            Object va = a.opt(f);
            Object vb = b.opt(f);
            if (va instanceof Number && vb instanceof Number) {
                if (Double.compare(((Number) va).doubleValue(), ((Number) vb).doubleValue()) != 0) return false;
            } else if (va == null ? vb != null : !va.equals(vb)) {
                return false;
            }
        }
        Object ma = a.has("meta") && !a.isNull("meta") ? a.opt("meta") : null;
        Object mb = b.has("meta") && !b.isNull("meta") ? b.opt("meta") : null;
        return stableJson(ma).equals(stableJson(mb));
    }

    private static MergeOut mergeThreeWay(JSONArray localArr, JSONArray remoteArr, JSONObject ancestor) throws Exception {
        LinkedHashMap<String, JSONObject> localMap = new LinkedHashMap<>();
        LinkedHashMap<String, JSONObject> remoteMap = new LinkedHashMap<>();
        List<String> allIds = new ArrayList<>();
        for (int i = 0; i < localArr.length(); i++) {
            JSONObject r = cloneRecord(localArr.getJSONObject(i));
            String id = r.getString("id");
            if (!localMap.containsKey(id)) allIds.add(id);
            localMap.put(id, r);
        }
        for (int i = 0; i < remoteArr.length(); i++) {
            JSONObject r = cloneRecord(remoteArr.getJSONObject(i));
            String id = r.getString("id");
            if (!localMap.containsKey(id) && !remoteMap.containsKey(id)) allIds.add(id);
            remoteMap.put(id, r);
        }

        LinkedHashMap<String, JSONObject> merged = new LinkedHashMap<>();
        MergeOut out = new MergeOut();

        for (String id : allIds) {
            JSONObject loc = localMap.get(id);
            JSONObject rem = remoteMap.get(id);
            String anc = ancestor != null ? ancestor.optString(id, "") : "";

            if (loc != null && rem == null) {
                merged.put(id, loc);
                out.pushed++;
                out.needsPush = true;
                continue;
            }
            if (loc == null && rem != null) {
                merged.put(id, rem);
                out.pulled++;
                out.localChanged = true;
                continue;
            }
            if (loc == null) continue;
            String lrev = loc.optString("rev", "");
            String rrev = rem.optString("rev", "");
            if (lrev.equals(rrev)) {
                merged.put(id, loc);
                continue;
            }
            if (!anc.isEmpty() && lrev.equals(anc)) {
                merged.put(id, rem);
                out.pulled++;
                out.localChanged = true;
                continue;
            }
            if (!anc.isEmpty() && rrev.equals(anc)) {
                merged.put(id, loc);
                out.pushed++;
                out.needsPush = true;
                continue;
            }
            if (loc.optBoolean("deleted", false) && rem.optBoolean("deleted", false)) {
                boolean remNewer = rem.optLong("updated", 0) > loc.optLong("updated", 0);
                merged.put(id, remNewer ? rem : loc);
                if (remNewer) { out.pulled++; out.localChanged = true; } else { out.pushed++; out.needsPush = true; }
                continue;
            }
            if (sameContent(loc, rem)) {
                boolean remNewer = rem.optLong("updated", 0) > loc.optLong("updated", 0);
                merged.put(id, remNewer ? rem : loc);
                if (remNewer) { out.pulled++; out.localChanged = true; } else { out.pushed++; out.needsPush = true; }
                continue;
            }

            merged.put(id, loc);
            out.pushed++;
            out.needsPush = true;
            JSONObject copy = conflictCopy(rem);
            String cid = copy.getString("id");
            if (!merged.containsKey(cid) && !localMap.containsKey(cid)) {
                merged.put(cid, copy);
                out.conflicts.add(cid);
                out.pulled++;
                out.localChanged = true;
            }
        }

        for (JSONObject r : merged.values()) out.records.put(r);
        return out;
    }

    private static ApiResp apiRequest(String urlStr, String method, String token, String curVer, JSONObject body, int timeoutMs) throws Exception {
        if (!urlStr.startsWith(API_BASE + "/")) {
            throw new Exception("拒绝向非 GitHub API 官方域名发送认证请求");
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod(method);
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestProperty("User-Agent", "InkDesk-Android/" + curVer);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("X-GitHub-Api-Version", "2022-11-28");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) { out.write(bytes); }
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = "";
            if (stream != null) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                try (InputStream in = stream) {
                    byte[] b = new byte[8192];
                    int n;
                    while ((n = in.read(b)) != -1) {
                        if (buf.size() + n > MAX_API_BYTES) throw new Exception("GitHub 响应体积超出上限");
                        buf.write(b, 0, n);
                    }
                }
                text = new String(buf.toByteArray(), StandardCharsets.UTF_8);
            }
            ApiResp resp = new ApiResp();
            resp.status = status;
            resp.text = text;
            String trimmed = text.trim();
            if (trimmed.startsWith("{")) {
                try { resp.json = new JSONObject(trimmed); } catch (Exception ignored) {}
            } else if (trimmed.startsWith("[")) {
                try { resp.jsonArray = new JSONArray(trimmed); } catch (Exception ignored) {}
            }
            return resp;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static JSONObject verifyPrivateRepo(String repo, String token, String curVer) throws Exception {
        ApiResp res = apiRequest(API_BASE + "/repos/" + repo, "GET", token, curVer, null, 12000);
        if (res.status == 401) throw new Exception("GitHub Token 无效或已过期，请重新生成");
        if (res.status == 404) throw new Exception("找不到仓库 " + repo + "，请确认仓库名正确且 Token 已授权访问该私有仓库");
        if (res.status == 403) throw new Exception("GitHub Token 权限不足或访问受限");
        if (res.status != 200 || res.json == null) throw new Exception("无法读取仓库信息，状态码 " + res.status);
        if (!res.json.optBoolean("private", false)) {
            throw new Exception("出于书稿安全保护，禁止向公开仓库（" + repo + "）同步书库，请使用私有（Private）仓库");
        }
        return res.json;
    }

    private static RemoteFile fetchRemoteFile(String repo, String branch, String filePath, String token, String curVer) throws Exception {
        String encPath = encodePath(filePath);
        String refQ = URLEncoder.encode(branch, "UTF-8");
        ApiResp res = apiRequest(API_BASE + "/repos/" + repo + "/contents/" + encPath + "?ref=" + refQ, "GET", token, curVer, null, 25000);
        RemoteFile out = new RemoteFile();
        if (res.status == 404) {
            out.exists = false;
            return out;
        }
        String blobSha = "";
        String contentB64 = "";
        int size = 0;

        if (res.status == 200 && res.json != null) {
            if ("dir".equals(res.json.optString("type"))) throw new Exception("远端路径是目录而非 JSON 文件");
            blobSha = res.json.optString("sha", "");
            size = res.json.optInt("size", 0);
            if ("base64".equals(res.json.optString("encoding"))) {
                String c = res.json.optString("content", "");
                if (!c.trim().isEmpty()) contentB64 = c;
            }
        } else if (res.status == 403 && res.text != null && res.text.toLowerCase(Locale.US).contains("too_large")) {
            int slash = filePath.lastIndexOf('/');
            String dir = slash >= 0 ? filePath.substring(0, slash) : "";
            String baseName = slash >= 0 ? filePath.substring(slash + 1) : filePath;
            String listUrl = dir.isEmpty()
                ? API_BASE + "/repos/" + repo + "/contents?ref=" + refQ
                : API_BASE + "/repos/" + repo + "/contents/" + encodePath(dir) + "?ref=" + refQ;
            ApiResp listRes = apiRequest(listUrl, "GET", token, curVer, null, 15000);
            if (listRes.status == 200 && listRes.jsonArray != null) {
                for (int i = 0; i < listRes.jsonArray.length(); i++) {
                    JSONObject e = listRes.jsonArray.optJSONObject(i);
                    if (e != null && baseName.equals(e.optString("name")) && "file".equals(e.optString("type"))) {
                        blobSha = e.optString("sha", "");
                        size = e.optInt("size", 0);
                        break;
                    }
                }
            }
            if (blobSha.isEmpty()) throw new Exception("远端书库超过 1 MB 且无法定位文件 SHA");
        } else if (res.status == 401) {
            throw new Exception("GitHub Token 无效或已过期");
        } else {
            String msg = res.json != null ? res.json.optString("message", "") : "";
            throw new Exception("读取远端同步文件失败，状态码 " + res.status + (msg.isEmpty() ? "" : "：" + msg));
        }

        if (contentB64.isEmpty() && !blobSha.isEmpty()) {
            ApiResp blobRes = apiRequest(API_BASE + "/repos/" + repo + "/git/blobs/" + URLEncoder.encode(blobSha, "UTF-8"), "GET", token, curVer, null, 35000);
            if (blobRes.status != 200 || blobRes.json == null) {
                throw new Exception("读取远端大文件失败，状态码 " + blobRes.status);
            }
            contentB64 = blobRes.json.optString("content", "");
            if (size == 0) size = blobRes.json.optInt("size", 0);
        }

        byte[] rawBytes = Base64.decode(contentB64.replaceAll("\\s+", ""), Base64.DEFAULT);
        String rawText = new String(rawBytes, StandardCharsets.UTF_8);
        if (rawText.startsWith("\uFEFF")) rawText = rawText.substring(1);
        JSONObject parsed = new JSONObject(rawText);
        if (parsed.optInt("version", 0) != 1 || parsed.optJSONArray("records") == null) {
            throw new Exception("远端同步文件缺少 version: 1 或 records 数组");
        }
        out.exists = true;
        out.sha = blobSha;
        out.size = size > 0 ? size : rawBytes.length;
        out.records = parsed.getJSONArray("records");
        return out;
    }

    private static JSONObject putRemoteFile(String repo, String branch, String filePath, String token, String curVer, JSONArray records, String prevSha) throws Exception {
        JSONObject payloadObj = new JSONObject()
            .put("version", 1)
            .put("app", "InkDesk")
            .put("appVersion", curVer)
            .put("syncedAt", isoNow())
            .put("records", records);
        byte[] jsonBytes = payloadObj.toString().getBytes(StandardCharsets.UTF_8);
        if (jsonBytes.length > MAX_API_BYTES) throw new Exception("书库体积超过 48 MB，无法上传至 GitHub");
        JSONObject body = new JSONObject()
            .put("message", "InkDesk Android sync (" + records.length() + " records, " + isoNow() + ")")
            .put("content", Base64.encodeToString(jsonBytes, Base64.NO_WRAP))
            .put("branch", branch);
        if (prevSha != null && !prevSha.isEmpty()) body.put("sha", prevSha);
        ApiResp res = apiRequest(API_BASE + "/repos/" + repo + "/contents/" + encodePath(filePath), "PUT", token, curVer, body, 45000);
        if (res.status == 409) {
            throw new Exception("__CONFLICT_409__");
        }
        if (res.status == 401) throw new Exception("GitHub Token 无效或已过期");
        if (res.status != 200 && res.status != 201) {
            String msg = res.json != null ? res.json.optString("message", "") : "";
            throw new Exception("上传至 GitHub 失败（" + res.status + "）" + (msg.isEmpty() ? "" : "：" + msg));
        }
        JSONObject out = new JSONObject();
        JSONObject contentObj = res.json != null ? res.json.optJSONObject("content") : null;
        JSONObject commitObj = res.json != null ? res.json.optJSONObject("commit") : null;
        out.put("remoteSha", contentObj != null ? contentObj.optString("sha", "") : "");
        out.put("commitSha", commitObj != null ? commitObj.optString("sha", "") : "");
        return out;
    }

    static JSONObject state(Context c) {
        SharedPreferences p = prefs(c);
        String repo = p.getString("repo", "");
        String branch = p.getString("branch", "main");
        String filePath = p.getString("filePath", "inkdesk/library.json");
        String token = p.getString("token", "");
        JSONObject lastSummary = null;
        try {
            String rawSum = p.getString("lastSummary", "");
            if (!rawSum.isEmpty()) lastSummary = new JSONObject(rawSum);
        } catch (Exception ignored) {}
        JSONObject out = new JSONObject();
        try {
            out.put("enabled", p.getBoolean("enabled", false))
               .put("configured", !repo.isEmpty() && !token.isEmpty())
               .put("repo", repo)
               .put("branch", branch.isEmpty() ? "main" : branch)
               .put("filePath", filePath.isEmpty() ? "inkdesk/library.json" : filePath)
               .put("hasToken", !token.isEmpty())
               .put("tokenMask", maskToken(token))
               .put("autoSync", p.getBoolean("autoSync", false))
               .put("syncing", false)
               .put("lastSyncAt", p.getLong("lastSyncAt", 0))
               .put("lastStatus", p.getString("lastStatus", ""))
               .put("lastError", p.getString("lastError", ""))
               .put("lastCommitSha", p.getString("lastCommitSha", ""))
               .put("lastRemoteSha", p.getString("lastRemoteSha", ""))
               .put("lastSummary", lastSummary != null ? lastSummary : JSONObject.NULL)
               .put("repoUrl", repo.isEmpty() ? "" : "https://github.com/" + repo);
        } catch (JSONException impossible) { throw new AssertionError(impossible); }
        return out;
    }

    static JSONObject setConfig(Context c, String rawJson) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            SharedPreferences.Editor ed = p.edit();
            try {
                JSONObject in = new JSONObject(rawJson == null ? "{}" : rawJson);
                boolean targetChanged = false;
                String curRepo = p.getString("repo", "");
                String curBranch = p.getString("branch", "main");
                String curPath = p.getString("filePath", "inkdesk/library.json");
                String curToken = p.getString("token", "");
                String nextRepo = curRepo, nextToken = curToken;

                if (in.has("repo")) {
                    String r = in.optString("repo", "").trim();
                    if (!r.isEmpty() && !validRepo(r)) return new JSONObject().put("error", "GitHub 仓库格式应为 owner/repo");
                    if (!r.equals(curRepo)) targetChanged = true;
                    nextRepo = r;
                    ed.putString("repo", r);
                }
                if (in.has("branch")) {
                    String b = in.optString("branch", "main").trim();
                    if (b.isEmpty()) b = "main";
                    if (!validBranch(b)) return new JSONObject().put("error", "分支名称格式不正确");
                    if (!b.equals(curBranch)) targetChanged = true;
                    ed.putString("branch", b);
                }
                if (in.has("filePath")) {
                    String fp = in.optString("filePath", "inkdesk/library.json").trim().replace('\\', '/');
                    if (fp.isEmpty()) fp = "inkdesk/library.json";
                    if (!validPath(fp)) return new JSONObject().put("error", "远端文件路径格式不正确");
                    if (!fp.equals(curPath)) targetChanged = true;
                    ed.putString("filePath", fp);
                }
                if (in.optBoolean("clearToken", false)) {
                    nextToken = "";
                    ed.putString("token", "").putBoolean("enabled", false).putBoolean("autoSync", false);
                } else if (in.has("token")) {
                    String t = in.optString("token", "").trim();
                    if (!t.isEmpty()) {
                        if (t.length() < 10 || t.length() > 300 || t.matches(".*\\s.*")) {
                            return new JSONObject().put("error", "GitHub Token 格式不正确");
                        }
                        nextToken = t;
                        ed.putString("token", t);
                    }
                }
                if (in.has("enabled")) ed.putBoolean("enabled", in.optBoolean("enabled", false));
                else if (!nextRepo.isEmpty() && !nextToken.isEmpty() && (in.has("repo") || in.has("token"))) ed.putBoolean("enabled", true);
                if (in.has("autoSync")) ed.putBoolean("autoSync", in.optBoolean("autoSync", false));
                if (targetChanged) {
                    ed.putString("lastRemoteSha", "").putString("lastCommitSha", "").putString("lastSyncedRevs", "{}")
                      .putString("lastStatus", "").putString("lastError", "").putString("lastSummary", "");
                }
                ed.commit();
            } catch (Exception e) {
                try { return new JSONObject().put("error", e.getMessage() != null ? e.getMessage() : "配置无效"); } catch (JSONException ignored) {}
            }
            return state(c);
        }
    }

    static JSONObject test(Context c) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            String repo = p.getString("repo", "").trim();
            String branch = p.getString("branch", "main").trim();
            String filePath = p.getString("filePath", "inkdesk/library.json").trim();
            String token = p.getString("token", "").trim();
            JSONObject out = new JSONObject();
            try {
                if (repo.isEmpty()) throw new Exception("请先配置 GitHub 私有仓库（如 owner/my-private-notes）");
                if (token.isEmpty()) throw new Exception("请先配置 GitHub Personal Access Token");
                String cur = Updater.currentVersion(c);
                JSONObject info = verifyPrivateRepo(repo, token, cur);
                RemoteFile rf = fetchRemoteFile(repo, branch.isEmpty() ? "main" : branch, filePath.isEmpty() ? "inkdesk/library.json" : filePath, token, cur);
                out.put("ok", true)
                   .put("repo", info.optString("full_name", repo))
                   .put("private", true)
                   .put("branch", branch.isEmpty() ? "main" : branch)
                   .put("filePath", filePath.isEmpty() ? "inkdesk/library.json" : filePath)
                   .put("remoteExists", rf.exists)
                   .put("remoteRecords", rf.records.length())
                   .put("remoteSha", rf.sha)
                   .put("remoteBytes", rf.size);
            } catch (Exception e) {
                try { out.put("ok", false).put("error", e.getMessage() != null ? e.getMessage() : "连接失败"); } catch (JSONException ignored) {}
            }
            return out;
        }
    }

    static JSONObject history(Context c, int limit) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            String repo = p.getString("repo", "").trim();
            String branch = p.getString("branch", "main").trim();
            String filePath = p.getString("filePath", "inkdesk/library.json").trim();
            String token = p.getString("token", "").trim();
            JSONObject out = new JSONObject();
            try {
                if (repo.isEmpty() || token.isEmpty()) throw new Exception("请先配置 GitHub 私有仓库与 Token");
                String cur = Updater.currentVersion(c);
                verifyPrivateRepo(repo, token, cur);
                int n = Math.max(1, Math.min(30, limit <= 0 ? 10 : limit));
                String q = "path=" + URLEncoder.encode(filePath, "UTF-8") + "&sha=" + URLEncoder.encode(branch, "UTF-8") + "&per_page=" + n;
                ApiResp res = apiRequest(API_BASE + "/repos/" + repo + "/commits?" + q, "GET", token, cur, null, 15000);
                JSONArray list = new JSONArray();
                if (res.status == 200 && res.jsonArray != null) {
                    for (int i = 0; i < res.jsonArray.length(); i++) {
                        JSONObject item = res.jsonArray.optJSONObject(i);
                        if (item == null) continue;
                        String sha = item.optString("sha", "");
                        JSONObject cm = item.optJSONObject("commit");
                        String msg = cm != null ? cm.optString("message", "").split("\n")[0] : "";
                        JSONObject committer = cm != null ? cm.optJSONObject("committer") : null;
                        JSONObject author = cm != null ? cm.optJSONObject("author") : null;
                        String date = committer != null ? committer.optString("date", "") : (author != null ? author.optString("date", "") : "");
                        String who = author != null ? author.optString("name", "") : "";
                        list.put(new JSONObject()
                            .put("sha", sha)
                            .put("shortSha", sha.length() > 7 ? sha.substring(0, 7) : sha)
                            .put("message", msg)
                            .put("date", date)
                            .put("author", who));
                    }
                } else if (res.status != 404 && res.status != 409) {
                    throw new Exception("读取提交历史失败，状态码 " + res.status);
                }
                out.put("ok", true).put("repo", repo).put("branch", branch).put("filePath", filePath).put("commits", list);
            } catch (Exception e) {
                try { out.put("ok", false).put("error", e.getMessage() != null ? e.getMessage() : "读取失败"); } catch (JSONException ignored) {}
            }
            return out;
        }
    }

    static JSONObject sync(Context c, String rawMode, boolean dryRun) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(c);
            String mode = ("pull".equals(rawMode) || "push".equals(rawMode)) ? rawMode : "sync";
            String repo = p.getString("repo", "").trim();
            String branch = p.getString("branch", "main").trim();
            if (branch.isEmpty()) branch = "main";
            String filePath = p.getString("filePath", "inkdesk/library.json").trim();
            if (filePath.isEmpty()) filePath = "inkdesk/library.json";
            String token = p.getString("token", "").trim();
            try {
                if (repo.isEmpty()) throw new Exception("请先配置 GitHub 私有仓库（如 owner/my-private-notes）");
                if (token.isEmpty()) throw new Exception("请先配置 GitHub Personal Access Token");
                String cur = Updater.currentVersion(c);
                verifyPrivateRepo(repo, token, cur);
                JSONObject ancestor = new JSONObject();
                try {
                    String rawAnc = p.getString("lastSyncedRevs", "{}");
                    if (!rawAnc.isEmpty()) ancestor = new JSONObject(rawAnc);
                } catch (Exception ignored) {}

                int attempts = 0;
                while (true) {
                    attempts++;
                    RemoteFile remote = fetchRemoteFile(repo, branch, filePath, token, cur);
                    JSONObject localBefore = Store.read(c);
                    JSONArray localRecords = localBefore.getJSONArray("records");
                    MergeOut merged = mergeThreeWay(localRecords, remote.records, ancestor);

                    boolean willWriteLocal = !"push".equals(mode) ? merged.localChanged : (!merged.conflicts.isEmpty() || merged.localChanged);
                    boolean willPushRemote = !"pull".equals(mode) && (!remote.exists || merged.needsPush || "push".equals(mode));

                    if (dryRun) {
                        return new JSONObject()
                            .put("ok", true).put("dryRun", true).put("mode", mode)
                            .put("repo", repo).put("branch", branch).put("filePath", filePath)
                            .put("toPull", merged.pulled).put("toPush", merged.pushed)
                            .put("conflicts", merged.conflicts.size())
                            .put("totalRecords", merged.records.length());
                    }

                    JSONObject pushedRes = null;
                    if (willPushRemote) {
                        try {
                            pushedRes = putRemoteFile(repo, branch, filePath, token, cur, merged.records, remote.sha);
                        } catch (Exception e) {
                            if ("__CONFLICT_409__".equals(e.getMessage()) && attempts < 3) continue;
                            if ("__CONFLICT_409__".equals(e.getMessage())) throw new Exception("远端同时有其他设备写入，请稍后重试");
                            throw e;
                        }
                    }

                    if (willWriteLocal) {
                        Store.applyCloudMerged(c, localRecords, merged.records);
                    }

                    long now = System.currentTimeMillis();
                    JSONObject nextRevs = new JSONObject();
                    if ("pull".equals(mode)) {
                        Map<String, String> remById = new HashMap<>();
                        for (int i = 0; i < remote.records.length(); i++) {
                            JSONObject rr = remote.records.getJSONObject(i);
                            remById.put(rr.getString("id"), rr.optString("rev", ""));
                        }
                        for (int i = 0; i < merged.records.length(); i++) {
                            JSONObject r = merged.records.getJSONObject(i);
                            String id = r.getString("id"), rev = r.optString("rev", "");
                            if (rev.equals(remById.get(id))) nextRevs.put(id, rev);
                            else if (ancestor.has(id)) nextRevs.put(id, ancestor.optString(id, ""));
                        }
                    } else {
                        for (int i = 0; i < merged.records.length(); i++) {
                            JSONObject r = merged.records.getJSONObject(i);
                            nextRevs.put(r.getString("id"), r.optString("rev", ""));
                        }
                    }

                    JSONObject lastSum = new JSONObject()
                        .put("mode", mode)
                        .put("pulled", merged.pulled)
                        .put("pushed", willPushRemote ? merged.pushed : 0)
                        .put("conflicts", merged.conflicts.size())
                        .put("totalRecords", merged.records.length());

                    String commitSha = pushedRes != null ? pushedRes.optString("commitSha", "") : p.getString("lastCommitSha", "");
                    String remoteSha = pushedRes != null && !pushedRes.optString("remoteSha", "").isEmpty()
                        ? pushedRes.optString("remoteSha", "") : (!remote.sha.isEmpty() ? remote.sha : p.getString("lastRemoteSha", ""));

                    p.edit()
                        .putBoolean("enabled", true)
                        .putLong("lastSyncAt", now)
                        .putString("lastStatus", merged.conflicts.isEmpty() ? "ok" : "conflict")
                        .putString("lastError", "")
                        .putString("lastCommitSha", commitSha)
                        .putString("lastRemoteSha", remoteSha)
                        .putString("lastSummary", lastSum.toString())
                        .putString("lastSyncedRevs", nextRevs.toString())
                        .commit();

                    return new JSONObject()
                        .put("ok", true).put("dryRun", false).put("mode", mode)
                        .put("repo", repo).put("branch", branch).put("filePath", filePath)
                        .put("remoteCreated", !remote.exists && pushedRes != null)
                        .put("pulled", merged.pulled)
                        .put("pushed", willPushRemote ? merged.pushed : 0)
                        .put("conflicts", merged.conflicts.size())
                        .put("totalRecords", merged.records.length())
                        .put("commitSha", commitSha)
                        .put("remoteSha", remoteSha)
                        .put("syncedAt", now)
                        .put("status", state(c));
                }
            } catch (Exception e) {
                String msg = e.getMessage() != null && !e.getMessage().trim().isEmpty() ? e.getMessage() : "GitHub 同步失败";
                if (!dryRun) {
                    p.edit().putLong("lastSyncAt", System.currentTimeMillis())
                     .putString("lastStatus", "error").putString("lastError", msg).commit();
                }
                JSONObject errOut = new JSONObject();
                try { errOut.put("ok", false).put("error", msg).put("status", state(c)); } catch (JSONException ignored) {}
                return errOut;
            }
        }
    }

    private GitHubSync() {}
}
