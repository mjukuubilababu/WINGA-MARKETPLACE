const crypto = require('crypto');

function clean(value,max=120){return String(value??'').trim().slice(0,max);}
function createOrganizationsApi(deps={}) {
  const {collectBody,sendJson,findSession,readAuthToken,ensureMarketplaceUser,isAdminSession,denyJson,getPostgresStore,clientIpForRequest}=deps;
  const send=(res,status,body)=>sendJson(res,status,body,{'Cache-Control':'private, no-store'});
  async function userFor(req,res){
    const session=findSession(readAuthToken(req));
    const user=ensureMarketplaceUser(session,res);
    return user||null;
  }
  async function adminFor(req,res){
    const session=findSession(readAuthToken(req));
    if(session&&isAdminSession(session))return session;
    await denyJson(res,403,'Hii area ni ya admin tu.',{ip:clientIpForRequest(req),method:req.method,path:req.url,
      event:'admin_organization_verification_denied',username:session?.username||'',
      reason:session?'insufficient_role':'missing_or_invalid_session'});
    return null;
  }
  async function handle(req,res,url){
    const path=url.pathname;
    if(!path.startsWith('/api/organizations')&&!path.startsWith('/api/admin/organizations'))return false;
    try{
      const store=getPostgresStore();
      if(path==='/api/admin/organizations/verifications'&&req.method==='GET'){
        if(!await adminFor(req,res))return true;
        if(!store.readOrganizationVerificationQueue){send(res,503,{code:'organizations_unavailable'});return true;}
        send(res,200,await store.readOrganizationVerificationQueue(50));return true;
      }
      const reviewMatch=path.match(/^\/api\/admin\/organizations\/verifications\/([A-Za-z0-9_-]{8,100})$/);
      if(reviewMatch&&req.method==='PATCH'){
        const admin=await adminFor(req,res);if(!admin)return true;
        if(!store.reviewOrganizationVerification){send(res,503,{code:'organizations_unavailable'});return true;}
        const payload=await collectBody(req,{maxBytes:2048});
        if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some(k=>!['status','reasonCode'].includes(k))
          ||!['APPROVED','REJECTED'].includes(payload.status)){
          send(res,400,{code:'verification_review_invalid'});return true;
        }
        const result=await store.reviewOrganizationVerification({verificationId:reviewMatch[1],status:payload.status,
          reviewerUsername:admin.username,reasonCode:clean(payload.reasonCode,80)});
        send(res,result.reviewed?200:result.code==='verification_not_found'?404:409,result);return true;
      }

      const user=await userFor(req,res);if(!user)return true;
      if(path==='/api/organizations'&&req.method==='GET'){
        if(!store?.listOrganizations){send(res,503,{code:'organizations_unavailable'});return true;}
        send(res,200,await store.listOrganizations(user.username));return true;
      }
      if(path==='/api/organizations'&&req.method==='POST'){
        if(!store?.createOrganization){send(res,503,{code:'organizations_unavailable'});return true;}
        const payload=await collectBody(req,{maxBytes:8192});
        const allowed=['legalName','displayName','organizationType','countryCode','registrationNumber','businessEmail','businessPhone','websiteUrl'];
        if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some(k=>!allowed.includes(k))){
          send(res,400,{code:'organization_payload_invalid'});return true;
        }
        const legalName=clean(payload.legalName,160),displayName=clean(payload.displayName,120);
        const countryCode=clean(payload.countryCode||'TZ',2).toUpperCase();
        const organizationType=clean(payload.organizationType||'COMPANY',24).toUpperCase();
        const businessEmail=clean(payload.businessEmail,254).toLowerCase();
        const businessPhone=clean(payload.businessPhone,32);
        const websiteUrl=clean(payload.websiteUrl,300);
        if(legalName.length<2||displayName.length<2||!/^[A-Z]{2}$/.test(countryCode)
          ||!['COMPANY','INSTITUTION','NONPROFIT','GOVERNMENT','OTHER'].includes(organizationType)
          ||(businessEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(businessEmail))
          ||(websiteUrl&&!/^https:\/\//i.test(websiteUrl))){
          send(res,400,{code:'organization_fields_invalid'});return true;
        }
        const result=await store.createOrganization({id:'org_'+crypto.randomUUID().replace(/-/g,''),createdBy:user.username,
          legalName,displayName,organizationType,countryCode,registrationNumber:clean(payload.registrationNumber,80),
          businessEmail,businessPhone,websiteUrl});
        send(res,result.created?201:409,result);return true;
      }
      const acceptMatch=path.match(/^\/api\/organizations\/([A-Za-z0-9_-]{8,100})\/invitations\/accept$/);
      if(acceptMatch&&req.method==='POST'){
        if(!store?.acceptOrganizationInvitation){send(res,503,{code:'organizations_unavailable'});return true;}
        const payload=await collectBody(req,{maxBytes:512});
        if(payload&&Object.keys(payload).length){send(res,400,{code:'invitation_payload_invalid'});return true;}
        const result=await store.acceptOrganizationInvitation(acceptMatch[1],user.username);
        send(res,result.accepted?200:404,result);return true;
      }
      const memberMatch=path.match(/^\/api\/organizations\/([A-Za-z0-9_-]{8,100})\/members\/([A-Za-z0-9_.-]{1,80})$/);
      if(memberMatch&&req.method==='PATCH'){
        if(!store?.setOrganizationMemberStatus){send(res,503,{code:'organizations_unavailable'});return true;}
        const payload=await collectBody(req,{maxBytes:1024});
        if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).join(',')!=='status'
          ||!['ACTIVE','REVOKED'].includes(payload.status)){
          send(res,400,{code:'membership_status_invalid'});return true;
        }
        const result=await store.setOrganizationMemberStatus({organizationId:memberMatch[1],username:memberMatch[2],
          actorUsername:user.username,status:payload.status});
        send(res,result.updated?200:result.code==='forbidden'?403:409,result);return true;
      }
      const membersMatch=path.match(/^\/api\/organizations\/([A-Za-z0-9_-]{8,100})\/members$/);
      if(membersMatch&&req.method==='POST'){
        if(!store?.addOrganizationMember){send(res,503,{code:'organizations_unavailable'});return true;}
        const payload=await collectBody(req,{maxBytes:2048});
        if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some(k=>!['username','role'].includes(k))){
          send(res,400,{code:'membership_payload_invalid'});return true;
        }
        const username=clean(payload.username,80),role=clean(payload.role,32).toUpperCase();
        if(!/^[A-Za-z0-9_.-]{1,80}$/.test(username)||!['ADMIN','AD_MANAGER','ANALYST','BILLING_MANAGER'].includes(role)){
          send(res,400,{code:'membership_fields_invalid'});return true;
        }
        const result=await store.addOrganizationMember({organizationId:membersMatch[1],username,role,actorUsername:user.username});
        send(res,result.updated?201:result.code==='forbidden'?403:result.code==='user_not_found'?404:409,result);return true;
      }
      const organizationMatch=path.match(/^\/api\/organizations\/([A-Za-z0-9_-]{8,100})$/);
      if(organizationMatch&&req.method==='GET'){
        if(!store?.getOrganization){send(res,503,{code:'organizations_unavailable'});return true;}
        const organization=await store.getOrganization(organizationMatch[1],user.username);
        send(res,organization?200:404,organization||{code:'organization_not_found'});return true;
      }
      send(res,404,{code:'organization_route_not_found'});return true;
    }catch(error){
      if(error?.code==='PAYLOAD_TOO_LARGE'){send(res,413,{code:'payload_too_large'});return true;}
      send(res,500,{code:'organizations_request_failed'});return true;
    }
  }
  return {handle};
}
module.exports={createOrganizationsApi};
