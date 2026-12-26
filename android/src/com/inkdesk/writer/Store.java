package com.inkdesk.writer;
import android.content.Context;
import android.util.AtomicFile;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.json.*;

final class Store {
    static AtomicFile file(Context c){return new AtomicFile(new File(c.getFilesDir(),"library.json"));}
    static synchronized JSONObject read(Context c) throws Exception {
        AtomicFile f=file(c);
        if(!f.getBaseFile().exists()&&!new File(f.getBaseFile()+".bak").exists())
            return new JSONObject().put("version",1).put("stamp","").put("records",new JSONArray());
        return new JSONObject(new String(f.readFully(),StandardCharsets.UTF_8));
    }
    private static void write(Context c,JSONObject data)throws Exception{
        byte[] buf=data.toString().getBytes(StandardCharsets.UTF_8);
        if(buf.length>48*1024*1024)throw new IOException("文件过大");
        AtomicFile f=file(c);FileOutputStream out=f.startWrite();
        try{out.write(buf);f.finishWrite(out);}catch(Exception e){f.failWrite(out);throw e;}
    }
    private static LinkedHashMap<String,JSONObject> index(JSONArray arr)throws Exception{
        LinkedHashMap<String,JSONObject> m=new LinkedHashMap<>();
        for(int i=0;i<arr.length();i++){JSONObject r=arr.getJSONObject(i);m.put(r.getString("id"),r);}
        return m;
    }
    static synchronized void save(Context c,JSONArray changes)throws Exception {
        JSONObject data=read(c);
        Map<String,JSONObject> map=index(data.getJSONArray("records"));
        for(JSONObject r:index(changes).values()){
            String id=r.getString("id");
            JSONObject old=map.get(id);
            if(old!=null&&old.optString("rev").equals(r.optString("prev")))r.put("base",old.optString("base"));
            r.remove("prev");map.put(id,r);
        }
        write(c,data.put("records",new JSONArray(map.values())));
    }
    static synchronized void preparePairing(Context c)throws Exception{
        // A newly paired computer may have restored an older backup with the same IDs.
        JSONObject current=read(c);
        JSONArray records=current.getJSONArray("records");
        for(int i=0;i<records.length();i++)records.getJSONObject(i).put("base","");
        write(c,current.put("stamp",""));
    }
    static synchronized JSONObject snapshot(Context c)throws Exception{
        JSONObject data=read(c);
        JSONArray changes=new JSONArray();
        for(JSONObject row:index(data.getJSONArray("records")).values())
            if(!row.getString("base").equals(row.getString("rev")))changes.put(row);
        return new JSONObject().put("stamp",data.optString("stamp")).put("changes",changes);
    }
    static synchronized void apply(Context c, JSONObject snapshot, JSONObject response)throws Exception{
        if(response.isNull("records"))return;
        JSONObject current=read(c);
        Map<String,JSONObject> sent=index(snapshot.getJSONArray("changes"));
        Map<String,JSONObject> all=index(response.getJSONArray("records"));
        // New edits that happened while waiting for the network stay dirty for the next pass.
        for(JSONObject local:index(current.getJSONArray("records")).values()){
            String id=local.getString("id"),rev=local.getString("rev");
            JSONObject before=sent.get(id), remote=all.get(id);
            if(before!=null&&before.getString("rev").equals(rev)&&remote!=null)continue;
            if(!local.getString("base").equals(rev)){
                if(before!=null&&remote!=null&&remote.getString("rev").equals(before.getString("rev")))
                    local.put("base",remote.getString("rev"));
                all.put(id,local);
            }else if(remote==null){
                // A different or restored computer must never erase the only phone copy.
                local.put("base","");all.put(id,local);
            }
        }
        write(c,current.put("records",new JSONArray(all.values())).put("stamp",response.getString("stamp")));
    }
    static synchronized JSONObject applyCloudMerged(Context c, JSONArray beforeRecords, JSONArray mergedRecords)throws Exception{
        JSONObject current=read(c);
        Map<String,JSONObject> before=index(beforeRecords);
        Map<String,JSONObject> all=index(mergedRecords);
        // Preserve any local edits made while the cloud sync request was in flight.
        for(JSONObject local:index(current.getJSONArray("records")).values()){
            String id=local.getString("id"), rev=local.optString("rev","");
            JSONObject snap=before.get(id);
            if(snap==null||!snap.optString("rev","").equals(rev)){
                all.put(id,local);
            }
        }
        String newStamp=UUID.randomUUID().toString().replace("-","");
        JSONObject next=current.put("records",new JSONArray(all.values())).put("stamp",newStamp);
        write(c,next);
        return next;
    }
}
