const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");

async function register(body, {existing, eligible=true, fail=false}={}) {
  let handler, grantCalls=0, output;
  const supabase = {
    rpc: async () => ({data:[{can_receive_credit:eligible}]}),
    from: () => ({
      select(){return this}, eq(){return this}, single(){return {data:existing}},
      limit(){return {data:[existing]}}, order(){return this}, update(){return this},
      insert(){return {error:null}}
    })
  };
  const modules = {
    express:{Router:()=>({post:(url,fn)=>{handler=fn}})}, uuid:{v4:randomUUID},
    "../services/acquisitionPush":{getAcquisitionPush:()=>({provision:async()=>null})},
    "../supabaseClient":{supabase,supabaseAdmin:{rpc:async(name,args)=>{
      grantCalls++;
      assert.equal(name,"diress_register_ios_v1");
      assert.equal(args.p_device,body.deviceId);
      assert.ok(!("amount" in args));
      return fail?{error:{code:"unavailable"}}:{data:{userId:randomUUID(),creditBalance:200}};
    }}}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/routes/registerAnonymousUserV3"),"utf8"),{
    module:{},require:n=>modules[n],console:{log(){},warn(){},error(){}}
  });
  await handler({body},{status(status){return {json:r=>{output={...r,status}}}}});
  return {...output,grantCalls};
}
const fresh={platform:"ios",deviceId:randomUUID(),appVersion:"1.8.0"};
test("new iOS registration returns only the server-selected credit",async()=>{
  const r=await register({...fresh,credit_balance:9999});
  assert.equal(r.status,200);assert.equal(r.creditBalance,200);assert.equal(r.grantCalls,1);
});
test("known account and already rewarded device retain their balance",async()=>{
  const existing={id:randomUUID(),device_id:fresh.deviceId,credit_balance:57,is_in_trial:true};
  for(const body of [fresh,{...fresh,userId:existing.id}]){
    const r=await register(body,{existing,eligible:false});
    assert.equal(r.grantCalls,0);assert.equal(r.userId,existing.id);assert.equal(r.creditBalance,57);
  }
});
test("no iOS grant on Android, web or unidentifiable devices",async()=>{
  for (const b of [{platform:"android"},{platform:"web"},{deviceId:null},{deviceId:"00000000-0000-0000-0000-000000000000"}]){
    const r=await register({...fresh,...b});assert.equal(r.grantCalls,0);assert.equal(r.creditBalance,0);
  }
});
test("RPC failure does not create a second or empty account",async()=>{
  const r=await register(fresh,{fail:true});assert.equal(r.status,503);assert.equal(r.grantCalls,1);
});
for (const version of [2,3]) test("v"+version+" trial events during disabled iOS offer stay limited",async()=>{
  const src=fs.readFileSync(require.resolve("../src/routes/revenuecatWebhookv"+version),"utf8");
  const start=src.indexOf("let creditsToAdd = packageCredits;");
  const end=src.indexOf("} else if (isTrialConversion)",start);
  assert.ok(start>0 && end>start);
  for(const [store,type,period_type,config,expected] of [
    ["APP_STORE","INITIAL_PURCHASE","TRIAL",false,200],
    ["APP_STORE","INITIAL_PURCHASE","TRIAL",true,200],
    ["APP_STORE","INITIAL_PURCHASE","NORMAL",false,2400],
    ["APP_STORE","RENEWAL","NORMAL",false,2400],
    ["PLAY_STORE","INITIAL_PURCHASE","TRIAL",true,150],
    ["PLAY_STORE","INITIAL_PURCHASE","TRIAL",false,2400],
  ]){
    const supabase={from:()=>({select(){return this},eq(){return this},order(){return this},gt(){return this},limit(){return this},maybeSingle(){return {data:{trial_enabled:config,trial_credits:store==="APP_STORE"?200:150}}}})};
    const result=await vm.runInNewContext("(async()=>{"+src.slice(start,end)+"} return creditsToAdd;})()",{
      store,type,period_type,supabase,userId:randomUUID(),packageCredits:2400,console:{warn(){},log(){}}
    });
    assert.equal(result,expected);
  }
});
