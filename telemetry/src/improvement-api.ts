import type { EventStore } from './store.ts';
import type { ObservatoryStore } from './observatory-store.ts';
import { normalizeCase, normalizeRun, compareRuns, object, required, trialIdentity, stable } from './benchmarks.ts';
import { saveWeeklyReview } from './reviews.ts';

const prefix='/api/observatory/';
const response=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8'}});
function annotations(value:any,label:string){if(value===undefined)return [];if(!Array.isArray(value)||value.length>100||value.some((v:any)=>typeof v!=='string'||v.length>10000))throw new Error(`${label} 必须为字符串数组`);return value;}
export function createImprovementHandler(events:EventStore,records:ObservatoryStore,token:string){
  return async(req:Request):Promise<Response|null>=>{
    const url=new URL(req.url);if(!url.pathname.startsWith(prefix))return null;
    const route=url.pathname.slice(prefix.length);if(!['weekly','cases','runs','compare','decisions'].includes(route))return null;
    if(token&&req.headers.get('authorization')!==`Bearer ${token}`)return response({error:'unauthorized'},401);
    try {
      const project=url.searchParams.get('project')||undefined;
      if(req.method==='GET'){
        if(route==='compare'){
          required(project,'project');
          const baseline=required(url.searchParams.get('baseline'),'baseline'),candidate=required(url.searchParams.get('candidate'),'candidate');
          const runs=records.list('run',project).map(r=>r.data as any);
          return response(compareRuns(runs,baseline,candidate));
        }
        const kind=({weekly:'weekly',cases:'case',runs:'run',decisions:'decision'} as any)[route];
        let items=records.list(kind,project);
        const id=url.searchParams.get('id');if(id)items=items.filter(i=>i.id===id);
        const week=url.searchParams.get('week');if(route==='weekly'&&week)items=items.filter(i=>i.data.week===week);
        return response({items});
      }
      if(req.method!=='POST')return response({error:'method not allowed'},405);
      if(Number(req.headers.get('content-length'))>2*1024*1024)return response({error:'request too large'},413);
      const text=await req.text();if(Buffer.byteLength(text)>2*1024*1024)return response({error:'request too large'},413);
      let body;try{body=object(JSON.parse(text));}catch{return response({error:'invalid JSON object'},400);}
      const project_id=required(body.project_id,'project_id');
      if(project_id.length>200)throw new Error('project_id 过长');
      const id=body.id===undefined?`${project_id}/${crypto.randomUUID()}`:required(body.id,'id');
      if(route==='weekly'){
        const timezone=body.timezone??records.get('project',project_id)?.data.timezone??'Asia/Shanghai';
        const report=saveWeeklyReview(events,records,project_id,required(body.week,'week'),required(timezone,'timezone'),{...(body.facts===undefined?{}:{facts:annotations(body.facts,'facts')}),...(body.hypotheses===undefined?{}:{hypotheses:annotations(body.hypotheses,'hypotheses')}),...(body.actions===undefined?{}:{actions:annotations(body.actions,'actions')})});
        return response(report,201);
      }
      if(route==='cases'){
        const data=normalizeCase(body.data);const prior=records.get('case',id);
        if(prior&&prior.project_id!==project_id)throw new Error('案例标识已属于其他项目');
        return response(records.put('case',id,project_id,data),201);
      }
      if(route==='runs'){
        const data=normalizeRun(body.data);
        const c=records.history('case',data.case_id).find((r:any)=>r.revision===data.case_revision);
        if(!c||c.project_id!==project_id)throw new Error('case_id/case_revision 不存在于项目');
        const cd=c.data as any;
        if(data.dataset!==cd.dataset||data.grader_version!==cd.grader_version||data.environment!==cd.environment||data.budget.timeout_seconds!==cd.budget.timeout_seconds||data.budget.max_tokens!==cd.budget.max_tokens)throw new Error('运行的 dataset/grader/environment/budget 必须匹配冻结案例');
        const prior=records.get('run',id);if(prior){if(prior.project_id!==project_id||JSON.stringify(prior.data)!==JSON.stringify(data))throw new Error('试验结果不可覆盖，使用新 trial 编号');return response(prior);}
        const sameConfig=records.list('run',project_id).filter(r=>r.data.config_id===data.config_id);
        if(sameConfig.some(r=>stable(r.data.config)!==stable(data.config)))throw new Error('config_id 已冻结；配置变化必须使用新 config_id');
        const dup=records.list('run',project_id).find(r=>r.data.config_id===data.config_id&&trialIdentity(r.data as any)===trialIdentity(data));
        if(dup)throw new Error('同配置同案例同 trial 已存在');
        if(data.outcome==='pass'&&(!data.checks||cd.checks.some((c:any)=>!data.checks!.some(result=>result.name===c.name&&result.passed))))throw new Error('pass 必须包含全部必要检查的通过证据');
        return response(records.put('run',id,project_id,data),201);
      }
      if(route==='decisions'){
        const d=object(body.data);if(!['adopt','adjust','rollback','observe'].includes(d.outcome))throw new Error('决策必须为 adopt/adjust/rollback/observe');
        const data={outcome:d.outcome,reason:required(d.reason,'reason'),evidence:annotations(d.evidence,'evidence'),actions:annotations(d.actions,'actions'),...(typeof d.baseline==='string'?{baseline:d.baseline}:{}),...(typeof d.candidate==='string'?{candidate:d.candidate}:{})};
        const prior=records.get('decision',id);if(prior&&prior.project_id!==project_id)throw new Error('决策标识属于其他项目');
        return response(records.put('decision',id,project_id,data),201);
      }
      return response({error:'method not allowed'},405);
    }catch(error){return response({error:error instanceof Error?error.message:'invalid request'},400);}
  };
}
