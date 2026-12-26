package com.inkdesk.writer;
import android.app.*;
import android.content.*;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.*;
import android.webkit.*;
import android.view.*;
import android.widget.Toast;
import android.widget.FrameLayout;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

public final class MainActivity extends Activity {
    private WebView view;
    private final ExecutorService queue=Executors.newSingleThreadExecutor();
    private String pendingExport;
    private boolean ready;
    private static final String BASE="https://appassets.androidplatform.net/";
    private static final String QUICK="com.inkdesk.writer.QUICK";
    private void js(String s){runOnUiThread(()->{if(ready&&!isDestroyed())view.evaluateJavascript(s,null);});}
    private void say(String s){runOnUiThread(()->Toast.makeText(this,s,Toast.LENGTH_LONG).show());}
    @Override protected void onCreate(Bundle b){
        super.onCreate(b);
        view=new WebView(this);
        view.setBackgroundColor(Color.rgb(248,248,244));
        WebSettings opts=view.getSettings();
        opts.setJavaScriptEnabled(true);
        opts.setDomStorageEnabled(true);
        opts.setAllowFileAccess(false);opts.setAllowContentAccess(false);
        opts.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        view.addJavascriptInterface(new Bridge(),"InkDeskBridge");
        view.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView w,WebResourceRequest r){return true;}
            @Override public WebResourceResponse shouldInterceptRequest(WebView w,WebResourceRequest r){
                String url=r.getUrl().toString();
                if(url.startsWith(BASE)){
                    String name=url.substring(BASE.length());
                    if(name.matches("index\\.html|app\\.css|app\\.js|studio\\.js|icons\\.js|icon\\.png")){
                        String mime=name.endsWith("html")?"text/html":name.endsWith("css")?"text/css":name.endsWith("png")?"image/png":"application/javascript";
                        try{return new WebResourceResponse(mime,"UTF-8",getAssets().open(name));}catch(IOException ignored){}
                    }
                }
                return new WebResourceResponse("text/plain","UTF-8",new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onPageFinished(WebView w,String url){ready=true;share(getIntent());}
        });
        FrameLayout box=new FrameLayout(this);
        box.addView(view,new FrameLayout.LayoutParams(-1,-1));
        if(Build.VERSION.SDK_INT>=35){
            box.setOnApplyWindowInsetsListener((v,in)->{
                android.graphics.Insets edge=in.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.ime()|WindowInsets.Type.displayCutout());
                v.setPadding(edge.left,edge.top,edge.right,edge.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(box);
        view.loadUrl(BASE+"index.html");
        try{Sync.schedule(this);}catch(Exception ignored){}
        try{
            ShortcutManager shortcuts=getSystemService(ShortcutManager.class);
            if(shortcuts!=null&&shortcuts.getDynamicShortcuts().isEmpty()){
                ShortcutInfo quick=new ShortcutInfo.Builder(this,"quick")
                    .setShortLabel("记灵感")
                    .setIcon(Icon.createWithResource(this,getApplicationInfo().icon))
                    .setIntent(new Intent(this,MainActivity.class).setAction(QUICK)).build();
                shortcuts.setDynamicShortcuts(java.util.Collections.singletonList(quick));
            }
        }catch(RuntimeException ignored){}
    }
    private void share(Intent i){
        if(i==null||!ready)return;
        if(QUICK.equals(i.getAction())){
            js("window.quickInk()");
            view.requestFocus();
            view.postDelayed(()->getSystemService(android.view.inputmethod.InputMethodManager.class).showSoftInput(view,0),200);
            setIntent(new Intent());
            return;
        }
        if(!Intent.ACTION_SEND.equals(i.getAction()))return;
        CharSequence s=i.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if(s!=null&&s.length()>0)js("window.sharedText("+JSONObject.quote(s.toString())+")");
        setIntent(new Intent());
    }
    @Override protected void onNewIntent(Intent i){super.onNewIntent(i);setIntent(i);share(i);}
    @Override protected void onResume(){super.onResume();if(ready)js("window.wakeInk()");}
    @Override protected void onPause(){js("window.pauseInk()");super.onPause();}
    @Override public void onBackPressed(){
        if(!ready){super.onBackPressed();return;}
        view.evaluateJavascript("window.backInk && window.backInk()",r->{if(!"true".equals(r))moveTaskToBack(true);});
    }
    @Override protected void onDestroy(){ready=false;queue.shutdown();view.destroy();super.onDestroy();}
    private class Bridge {
        @JavascriptInterface public String load(){
            try{return Store.read(MainActivity.this).toString();}catch(Exception e){return "{\"error\":\"本地书库读取异常，请勿卸载应用。\"}";}
        }
        @JavascriptInterface public boolean save(String s){
            try{Store.save(MainActivity.this,new JSONArray(s));return true;}catch(Exception e){return false;}
        }
        @JavascriptInterface public String state(){return Sync.state(MainActivity.this).toString();}
        @JavascriptInterface public String updateState(){return Updater.state(MainActivity.this).toString();}
        @JavascriptInterface public void checkUpdate(boolean force){
            queue.execute(()->{
                try{JSONObject result=Updater.check(getApplicationContext(),force);
                    js("window.updateDone && window.updateDone("+result.toString()+")");
                }catch(Exception e){js("window.updateDone && window.updateDone({error:'检查更新失败'})");}
            });
        }
        @JavascriptInterface public String setUpdateConfig(String json){
            return Updater.setConfig(getApplicationContext(),json).toString();
        }
        @JavascriptInterface public void openReleaseUrl(String url){
            if(!Updater.isSafeReleaseUrl(url)){say("仅允许打开 GitHub 官方发布链接");return;}
            runOnUiThread(()->{
                try{startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse(url)));}
                catch(Exception e){say("无法打开浏览器");}
            });
        }
        @JavascriptInterface public void sync(String action,String ip){
            queue.execute(()->{
                try{JSONObject result=Sync.run(getApplicationContext(),action,ip);
                    js("window.syncDone("+result.toString()+")");
                }catch(Exception e){js("window.syncDone({error:'暂时无法连接电脑'})");}
            });
        }
        @JavascriptInterface public String ghSyncState(){return GitHubSync.state(getApplicationContext()).toString();}
        @JavascriptInterface public String ghSyncConfig(String json){return GitHubSync.setConfig(getApplicationContext(),json).toString();}
        @JavascriptInterface public void ghSyncTest(){
            queue.execute(()->{
                try{JSONObject result=GitHubSync.test(getApplicationContext());
                    js("window.ghSyncTestDone && window.ghSyncTestDone("+result.toString()+")");
                }catch(Exception e){js("window.ghSyncTestDone && window.ghSyncTestDone({ok:false,error:'检测失败'})");}
            });
        }
        @JavascriptInterface public void ghSyncRun(String mode,boolean dryRun){
            queue.execute(()->{
                try{JSONObject result=GitHubSync.sync(getApplicationContext(),mode,dryRun);
                    js("window.ghSyncDone && window.ghSyncDone("+result.toString()+")");
                }catch(Exception e){js("window.ghSyncDone && window.ghSyncDone({ok:false,error:'GitHub 同步失败'})");}
            });
        }
        @JavascriptInterface public void ghSyncHistory(int limit){
            queue.execute(()->{
                try{JSONObject result=GitHubSync.history(getApplicationContext(),limit);
                    js("window.ghSyncHistoryDone && window.ghSyncHistoryDone("+result.toString()+")");
                }catch(Exception e){js("window.ghSyncHistoryDone && window.ghSyncHistoryDone({ok:false,error:'读取提交历史失败'})");}
            });
        }
        @JavascriptInterface public void exportFile(String name,String payload){
            runOnUiThread(()->{
                pendingExport=payload;
                Intent i=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(name.endsWith(".json")?"application/json":"text/plain");
                i.putExtra(Intent.EXTRA_TITLE,name.replaceAll("[/\\\\]","_"));
                try{startActivityForResult(i,12);}catch(Exception e){say("无法打开文件管理器");}
            });
        }
        @JavascriptInterface public void importFile(){
            runOnUiThread(()->{
                Intent i=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                try{startActivityForResult(i,13);}catch(Exception e){say("无法打开文件管理器");}
            });
        }
        @JavascriptInterface public void pickImage(){
            runOnUiThread(()->{
                Intent i=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
                try{startActivityForResult(i,14);}catch(Exception e){say("无法打开相册或文件管理器");}
            });
        }
    }
    @Override protected void onActivityResult(int request,int result,Intent i){
        super.onActivityResult(request,result,i);
        if(result!=RESULT_OK||i==null||i.getData()==null){pendingExport=null;return;}
        Uri uri=i.getData();
        if(!"content".equals(uri.getScheme())){say("请从文件管理器选择文件");return;}
        final String payload=pendingExport;pendingExport=null;
        queue.execute(()->{
            try{
                if(request==12&&payload!=null){
                    try(OutputStream s=getContentResolver().openOutputStream(uri,"wt")){s.write(payload.getBytes(StandardCharsets.UTF_8));}
                    say("已导出");
                }else if(request==13){
                    try(InputStream s=getContentResolver().openInputStream(uri);ByteArrayOutputStream buf=new ByteArrayOutputStream()){
                        int n;byte[] bytes=new byte[8192];
                        while((n=s.read(bytes))!=-1){if(buf.size()+n>48*1024*1024)throw new IOException();buf.write(bytes,0,n);}
                        js("window.importInk("+JSONObject.quote(new String(buf.toByteArray(),StandardCharsets.UTF_8))+",'')");
                    }
                }else if(request==14){
                    String mime=getContentResolver().getType(uri);
                    if(mime==null||!mime.matches("image/(png|jpeg|webp|gif)"))mime="image/jpeg";
                    try(InputStream s=getContentResolver().openInputStream(uri);ByteArrayOutputStream buf=new ByteArrayOutputStream()){
                        int n;byte[] bytes=new byte[8192];
                        while((n=s.read(bytes))!=-1){if(buf.size()+n>12*1024*1024)throw new IOException();buf.write(bytes,0,n);}
                        String dataUrl="data:"+mime+";base64,"+android.util.Base64.encodeToString(buf.toByteArray(),android.util.Base64.NO_WRAP);
                        js("window.imagePicked && window.imagePicked("+JSONObject.quote(dataUrl)+")");
                    }
                }
            }catch(Exception e){say("文件读写失败，请检查文件大小和磁盘空间");}
        });
    }
}

