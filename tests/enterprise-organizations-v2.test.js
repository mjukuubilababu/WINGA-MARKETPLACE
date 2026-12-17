const test = require('node:test');
const assert = require('node:assert/strict');
const migration = require('../backend/migrations/enterprise-organizations-v2');
const { MIGRATIONS } = require('../backend/migrations');

test('Enterprise Organizations V2 migration is registered and additive', () => {
  assert.equal(migration.id, '2026121701_enterprise_organizations_v2');
  assert.ok(MIGRATIONS.some(item => item.id === migration.id));
  const sql = migration.statements.join('\n');
  for (const table of ['organizations','organization_members','organization_verifications','organization_brands']) {
    assert.match(sql, new RegExp('CREATE TABLE IF NOT EXISTS ' + table));
  }
  assert.match(sql, /REFERENCES users\(username\)/);
  assert.match(sql, /CHECK \(role IN \('OWNER','ADMIN','AD_MANAGER','ANALYST','BILLING_MANAGER'\)\)/);
  assert.match(sql, /private_document_key TEXT NOT NULL/);
  assert.match(sql, /document_sha256 CHAR\(64\) NOT NULL/);
  assert.doesNotMatch(sql, /DROP TABLE|TRUNCATE|DELETE FROM/);
});

test('organization store requires active organization administrators for membership and verification writes', async () => {
  const { createOrganizationStore } = require('../backend/organization-store');
  const calls = [];
  const client = {
    query: async (sql, params=[]) => {
      calls.push({sql,params});
      if (sql.includes('SELECT role FROM organization_members')) return {rowCount:1,rows:[{role:'ANALYST'}]};
      if (sql.includes('SELECT status FROM organizations')) return {rowCount:1,rows:[{status:'ACTIVE'}]};
      return {rowCount:0,rows:[]};
    }
  };
  const store=createOrganizationStore({query:client.query,withTransaction:work=>work(client),toISOString:value=>value?.toISOString?.()||''});
  const member=await store.addOrganizationMember({organizationId:'org1',actorUsername:'analyst',username:'newuser',role:'AD_MANAGER'});
  assert.deepEqual(member,{updated:false,code:'forbidden'});
  const verification=await store.submitOrganizationVerification({organizationId:'org1',submittedBy:'analyst',id:'v1',
    documentType:'BUSINESS_REGISTRATION',privateDocumentKey:'private/object/key',documentSha256:'a'.repeat(64)});
  assert.deepEqual(verification,{submitted:false,code:'forbidden'});
  assert.equal(calls.length,2);
});

test('organization store rejects owner role assignment and protects the owner membership', async () => {
  const { createOrganizationStore } = require('../backend/organization-store');
  const client={query:async sql=>sql.includes('SELECT role FROM organization_members')
    ?{rowCount:1,rows:[{role:'OWNER'}]}:{rowCount:0,rows:[]}};
  const store=createOrganizationStore({query:client.query,withTransaction:work=>work(client),toISOString:()=>''});
  assert.deepEqual(await store.addOrganizationMember({organizationId:'org1',actorUsername:'owner',username:'other',role:'OWNER'}),
    {updated:false,code:'invalid_role'});
});


test('Organizations API creates organizations for authenticated marketplace users and normalizes fields', async () => {
  const { createOrganizationsApi } = require('../backend/organizations-api');
  let created;
  const api=createOrganizationsApi({
    collectBody:async()=>({legalName:'Willy Trading Ltd',displayName:'Willy Trading',countryCode:'tz',businessEmail:'INFO@example.com'}),
    sendJson:(res,status,body)=>{res.status=status;res.body=body;},
    findSession:token=>token==='user-token'?{username:'willy',role:'buyer'}:null,
    readAuthToken:()=> 'user-token',
    ensureMarketplaceUser:session=>session?{username:session.username}:null,
    getPostgresStore:()=>({createOrganization:async input=>{created=input;return {created:true,organization:{id:input.id}};},
      listOrganizations:async()=>[],getOrganization:async()=>null})
  });
  const res={};
  assert.equal(await api.handle({method:'POST'},res,new URL('https://winga.test/api/organizations')),true);
  assert.equal(res.status,201);
  assert.equal(created.createdBy,'willy');
  assert.equal(created.countryCode,'TZ');
  assert.equal(created.businessEmail,'info@example.com');
});

test('Organizations API rejects unauthenticated access before reading request body', async () => {
  const { createOrganizationsApi } = require('../backend/organizations-api');
  let bodyReads=0;
  const api=createOrganizationsApi({collectBody:async()=>{bodyReads++;return {};},sendJson:(res,status,body)=>{res.status=status;res.body=body;},
    findSession:()=>null,readAuthToken:()=>'',ensureMarketplaceUser:(session,res)=>{res.status=401;return null;},getPostgresStore:()=>({})});
  const res={};
  await api.handle({method:'GET'},res,new URL('https://winga.test/api/organizations'));
  assert.equal(res.status,401);
  assert.equal(bodyReads,0);
});

test('Organizations API keeps verification review behind platform admin authorization', async () => {
  const { createOrganizationsApi } = require('../backend/organizations-api');
  let reviews=0,denials=0;
  const api=createOrganizationsApi({collectBody:async()=>({status:'APPROVED'}),sendJson:(res,status,body)=>{res.status=status;res.body=body;},
    findSession:()=>({username:'staff',role:'moderator'}),readAuthToken:()=> 'staff-token',
    isAdminSession:()=>false,denyJson:async(res,status)=>{denials++;res.status=status;},
    clientIpForRequest:()=> '127.0.0.1',getPostgresStore:()=>({reviewOrganizationVerification:async()=>{reviews++;return {reviewed:true};}})});
  const res={};
  await api.handle({method:'PATCH',url:'/api/admin/organizations/verifications/verification123'},res,
    new URL('https://winga.test/api/admin/organizations/verifications/verification123'));
  assert.equal(res.status,403);
  assert.equal(denials,1);
  assert.equal(reviews,0);
});

test('Organizations API rejects unsupported organization and membership fields', async () => {
  const { createOrganizationsApi } = require('../backend/organizations-api');
  const api=createOrganizationsApi({collectBody:async()=>({legalName:'X',displayName:'X',unexpected:'field'}),
    sendJson:(res,status,body)=>{res.status=status;res.body=body;},findSession:()=>({username:'willy'}),
    readAuthToken:()=> 'token',ensureMarketplaceUser:session=>session,getPostgresStore:()=>({createOrganization:async()=>({created:true})})});
  const res={};
  await api.handle({method:'POST'},res,new URL('https://winga.test/api/organizations'));
  assert.equal(res.status,400);
  assert.equal(res.body.code,'organization_payload_invalid');
});
