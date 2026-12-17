const ALLOWED_ROLES = new Set(['OWNER','ADMIN','AD_MANAGER','ANALYST','BILLING_MANAGER']);
const MANAGE_ROLES = new Set(['OWNER','ADMIN']);

function createOrganizationStore({ query, withTransaction, toISOString }) {
  async function createOrganization(input = {}) {
    return withTransaction(async client => {
      const user = await client.query("SELECT username FROM users WHERE username=$1 AND status='active' FOR SHARE", [input.createdBy]);
      if (!user.rowCount) return { created: false, code: 'user_not_found' };
      const inserted = await client.query(`INSERT INTO organizations
        (id,legal_name,display_name,organization_type,country_code,registration_number,business_email,business_phone,website_url,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        RETURNING id,legal_name AS "legalName",display_name AS "displayName",organization_type AS "organizationType",
          country_code AS "countryCode",registration_number AS "registrationNumber",business_email AS "businessEmail",
          business_phone AS "businessPhone",website_url AS "websiteUrl",status,verification_status AS "verificationStatus",
          created_at AS "createdAt"`,
      [input.id,input.legalName,input.displayName,input.organizationType || 'COMPANY',input.countryCode || 'TZ',
        input.registrationNumber || '',input.businessEmail || '',input.businessPhone || '',input.websiteUrl || '',input.createdBy]);
      await client.query(`INSERT INTO organization_members(organization_id,username,role,membership_status,invited_by)
        VALUES($1,$2,'OWNER','ACTIVE',$2)`,[input.id,input.createdBy]);
      const row=inserted.rows[0];
      return { created: true, organization: { ...row, createdAt: toISOString(row.createdAt) } };
    });
  }

  async function listOrganizations(username = '') {
    const result=await query(`SELECT o.id,o.legal_name AS "legalName",o.display_name AS "displayName",
      o.organization_type AS "organizationType",o.country_code AS "countryCode",o.status,
      o.verification_status AS "verificationStatus",m.role,m.membership_status AS "membershipStatus",
      o.created_at AS "createdAt"
      FROM organization_members m JOIN organizations o ON o.id=m.organization_id
      WHERE m.username=$1 AND m.membership_status='ACTIVE' AND o.status='ACTIVE'
      ORDER BY o.created_at DESC,o.id DESC`,[username]);
    return (result.rows||[]).map(row=>({...row,createdAt:toISOString(row.createdAt)}));
  }

  async function getOrganization(organizationId, username) {
    const result=await query(`SELECT o.id,o.legal_name AS "legalName",o.display_name AS "displayName",
      o.organization_type AS "organizationType",o.country_code AS "countryCode",
      o.registration_number AS "registrationNumber",o.business_email AS "businessEmail",
      o.business_phone AS "businessPhone",o.website_url AS "websiteUrl",o.status,
      o.verification_status AS "verificationStatus",m.role,m.membership_status AS "membershipStatus",
      o.created_at AS "createdAt",o.updated_at AS "updatedAt"
      FROM organizations o JOIN organization_members m ON m.organization_id=o.id
      WHERE o.id=$1 AND m.username=$2 AND m.membership_status='ACTIVE' AND o.status='ACTIVE'`,
    [organizationId,username]);
    const row=result.rows?.[0];return row?{...row,createdAt:toISOString(row.createdAt),updatedAt:toISOString(row.updatedAt)}:null;
  }

  async function addOrganizationMember(input = {}) {
    return withTransaction(async client=>{
      const access=await client.query(`SELECT role FROM organization_members
        WHERE organization_id=$1 AND username=$2 AND membership_status='ACTIVE' FOR UPDATE`,
      [input.organizationId,input.actorUsername]);
      if(!access.rowCount||!MANAGE_ROLES.has(access.rows[0].role))return {updated:false,code:'forbidden'};
      if(!ALLOWED_ROLES.has(input.role)||input.role==='OWNER')return {updated:false,code:'invalid_role'};
      const target=await client.query("SELECT username FROM users WHERE username=$1 AND status='active'",[input.username]);
      if(!target.rowCount)return {updated:false,code:'user_not_found'};
      const result=await client.query(`INSERT INTO organization_members(organization_id,username,role,membership_status,invited_by)
        VALUES($1,$2,$3,'INVITED',$4)
        ON CONFLICT(organization_id,username) DO UPDATE SET role=EXCLUDED.role,membership_status='INVITED',
          invited_by=EXCLUDED.invited_by,updated_at=NOW(),row_version=organization_members.row_version+1
        WHERE organization_members.role<>'OWNER'
        RETURNING organization_id AS "organizationId",username,role,membership_status AS "membershipStatus"`,
      [input.organizationId,input.username,input.role,input.actorUsername]);
      return result.rowCount?{updated:true,member:result.rows[0]}:{updated:false,code:'owner_protected'};
    });
  }

  async function setOrganizationMemberStatus(input = {}) {
    if(!['ACTIVE','REVOKED'].includes(input.status))return {updated:false,code:'invalid_status'};
    return withTransaction(async client=>{
      const actor=await client.query(`SELECT role FROM organization_members WHERE organization_id=$1
        AND username=$2 AND membership_status='ACTIVE' FOR UPDATE`,[input.organizationId,input.actorUsername]);
      if(!actor.rowCount||!MANAGE_ROLES.has(actor.rows[0].role))return {updated:false,code:'forbidden'};
      const result=await client.query(`UPDATE organization_members SET membership_status=$3,updated_at=NOW(),
        row_version=row_version+1 WHERE organization_id=$1 AND username=$2 AND role<>'OWNER'
        RETURNING organization_id AS "organizationId",username,role,membership_status AS "membershipStatus"`,
      [input.organizationId,input.username,input.status]);
      return result.rowCount?{updated:true,member:result.rows[0]}:{updated:false,code:'member_not_found'};
    });
  }

  async function submitOrganizationVerification(input = {}) {
    return withTransaction(async client=>{
      const access=await client.query(`SELECT role FROM organization_members
        WHERE organization_id=$1 AND username=$2 AND membership_status='ACTIVE' FOR UPDATE`,
      [input.organizationId,input.submittedBy]);
      if(!access.rowCount||!MANAGE_ROLES.has(access.rows[0].role))return {submitted:false,code:'forbidden'};
      const org=await client.query("SELECT status FROM organizations WHERE id=$1 FOR UPDATE",[input.organizationId]);
      if(!org.rowCount||org.rows[0].status!=='ACTIVE')return {submitted:false,code:'organization_not_found'};
      const result=await client.query(`INSERT INTO organization_verifications
        (id,organization_id,submitted_by,document_type,private_document_key,document_sha256)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id,status,submitted_at AS "submittedAt"`,
      [input.id,input.organizationId,input.submittedBy,input.documentType,input.privateDocumentKey,input.documentSha256]);
      await client.query("UPDATE organizations SET verification_status='PENDING',updated_at=NOW(),row_version=row_version+1 WHERE id=$1",[input.organizationId]);
      const row=result.rows[0];return {submitted:true,verification:{...row,submittedAt:toISOString(row.submittedAt)}};
    });
  }


  async function acceptOrganizationInvitation(organizationId, username) {
    const result=await query(`UPDATE organization_members SET membership_status='ACTIVE',updated_at=NOW(),
      row_version=row_version+1 WHERE organization_id=$1 AND username=$2 AND membership_status='INVITED'
      RETURNING organization_id AS "organizationId",username,role,membership_status AS "membershipStatus"`,
    [organizationId,username]);
    return result.rowCount?{accepted:true,member:result.rows[0]}:{accepted:false,code:'invitation_not_found'};
  }

  async function readOrganizationVerificationQueue(limit = 50) {
    const safeLimit=Math.max(1,Math.min(Number(limit)||50,100));
    const result=await query(`SELECT v.id,v.organization_id AS "organizationId",o.legal_name AS "legalName",
      o.display_name AS "displayName",v.submitted_by AS "submittedBy",v.document_type AS "documentType",
      v.status,v.submitted_at AS "submittedAt"
      FROM organization_verifications v JOIN organizations o ON o.id=v.organization_id
      WHERE v.status='PENDING' ORDER BY v.submitted_at ASC,v.id ASC LIMIT $1`,[safeLimit]);
    return (result.rows||[]).map(row=>({...row,submittedAt:toISOString(row.submittedAt)}));
  }

  async function reviewOrganizationVerification(input = {}) {
    if(!['APPROVED','REJECTED'].includes(input.status))return {reviewed:false,code:'invalid_status'};
    return withTransaction(async client=>{
      const record=await client.query(`SELECT id,organization_id,status FROM organization_verifications
        WHERE id=$1 FOR UPDATE`,[input.verificationId]);
      if(!record.rowCount)return {reviewed:false,code:'verification_not_found'};
      if(record.rows[0].status!=='PENDING')return {reviewed:false,code:'verification_already_reviewed'};
      await client.query(`UPDATE organization_verifications SET status=$2,reviewer_username=$3,
        review_reason_code=$4,reviewed_at=NOW() WHERE id=$1`,
      [input.verificationId,input.status,input.reviewerUsername,input.reasonCode||'']);
      await client.query(`UPDATE organizations SET verification_status=$2,updated_at=NOW(),
        row_version=row_version+1 WHERE id=$1`,
      [record.rows[0].organization_id,input.status==='APPROVED'?'VERIFIED':'REJECTED']);
      return {reviewed:true,verificationId:input.verificationId,status:input.status};
    });
  }

  return { createOrganization,listOrganizations,getOrganization,addOrganizationMember,setOrganizationMemberStatus,submitOrganizationVerification,acceptOrganizationInvitation,readOrganizationVerificationQueue,reviewOrganizationVerification };
}
module.exports={createOrganizationStore};
