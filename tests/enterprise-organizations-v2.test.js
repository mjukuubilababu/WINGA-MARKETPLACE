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
