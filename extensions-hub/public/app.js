const csrf=()=>document.cookie.split(';').map(value=>value.trim()).find(value=>value.startsWith('__Host-vast_hub_csrf='))?.split('=').slice(1).join('=')||''
const result=async(response)=>{const body=await response.json();if(!response.ok)throw new Error(body.error||'Request failed.');return body}
const mutate=async(url,body,contentType='application/json')=>result(await fetch(url,{method:'POST',credentials:'same-origin',headers:{'content-type':contentType,'x-csrf-token':decodeURIComponent(csrf())},body}))

document.addEventListener('click',async(event)=>{
  const button=event.target.closest('[data-action]')
  if(!button)return
  const action=button.dataset.action
  if(!csrf())return
  button.disabled=true
  try{
    const note=button.dataset.review?document.querySelector(`[data-review-note="${CSS.escape(button.dataset.review)}"]`)?.value||'':''
    await mutate(button.dataset.url,JSON.stringify(action==='submit'?{warrantyAccepted:true}:{action,note}))
    location.reload()
  }catch(error){alert(error.message)}finally{button.disabled=false}
})

function dashboardForm(selector, waiting, submit) {
  for (const form of document.querySelectorAll(selector)) {
    const button = form.querySelector('button[type="submit"]')
    const status = form.querySelector('.dashboard-status')
    form.addEventListener('submit', async event => {
      event.preventDefault()
      if (button.disabled) return
      const fields = Object.fromEntries(new FormData(form))
      button.disabled = true
      status.hidden = false
      status.dataset.state = 'pending'
      status.textContent = waiting
      try {
        await submit(form, fields, status)
      } catch (error) {
        status.dataset.state = 'error'
        status.textContent = error.message
      } finally {
        button.disabled = false
      }
    })
  }
}

for (const form of document.querySelectorAll('#create-extension-form, .listing-data-form')) {
  const { dataPractice, privacyPolicyUrl, remoteServices } = form.elements
  const sync = () => {
    const external = dataPractice.value === 'external-processing'
    remoteServices.disabled = !external
    remoteServices.required = external
    remoteServices.closest('label').hidden = !external
    privacyPolicyUrl.required = external
  }
  dataPractice.addEventListener('change', sync)
  sync()
}

const createForm = document.querySelector('#create-extension-form')
if (createForm) {
  const { name, slug } = createForm.elements
  let edited = false
  slug.addEventListener('input', () => { edited = Boolean(slug.value) })
  name.addEventListener('input', () => {
    if (!edited) slug.value = name.value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64).replace(/-$/, '')
  })
}

dashboardForm('#create-extension-form', 'Creating listing…', async (_form, fields) => {
  const { id } = await mutate('/v1/publisher/extensions', JSON.stringify(fields))
  location.assign(`/dashboard?extension=${encodeURIComponent(id)}`)
})

dashboardForm('#accept-terms-form', 'Accepting terms…', async () => {
  await mutate('/v1/publisher/terms/accept', JSON.stringify({ accepted: true }))
  location.reload()
})

dashboardForm('.listing-data-form', 'Saving data practices…', async (form, fields, status) => {
  await mutate(`/v1/publisher/extensions/${encodeURIComponent(form.dataset.extensionId)}/data-practices`, JSON.stringify(fields))
  status.dataset.state = 'success'
  status.textContent = 'Data practices saved.'
})

function refreshDashboardRelease(id) {
  history.replaceState(null, '', '#' + encodeURIComponent(id))
  location.reload()
}

const activeRelease = document.getElementById(location.hash.slice(1))
if (activeRelease?.matches('.dashboard-release')) activeRelease.open = true

dashboardForm('.dashboard-submit', 'Submitting release…', async (form, fields) => {
  await mutate(form.dataset.url, JSON.stringify({ warrantyAccepted: fields.warrantyAccepted === 'on' }))
  refreshDashboardRelease(form.closest('.dashboard-release').id)
})

document.querySelector('#report-extension-form')?.addEventListener('submit',async(event)=>{
  event.preventDefault()
  const form=event.currentTarget
  const button=form.querySelector('button[type="submit"]')
  button.disabled=true
  try{await mutate(`/v1/extensions/${encodeURIComponent(form.dataset.extensionId)}/reports`,JSON.stringify(Object.fromEntries(new FormData(form))));form.reset();alert('Report received for human review.')}catch(error){alert(error.message)}finally{button.disabled=false}
})

for(const form of document.querySelectorAll('.report-review-form'))form.addEventListener('submit',async(event)=>{
  event.preventDefault()
  const button=form.querySelector('button[type="submit"]')
  const values=Object.fromEntries(new FormData(form))
  button.disabled=true
  try{
    await mutate(`/v1/review/reports/${encodeURIComponent(form.dataset.reportId)}`,JSON.stringify({status:values.status,reason:values.reason,publisherNotified:values.publisherNotified==='true',legalHold:values.legalHold==='true'}))
    location.reload()
  }catch(error){alert(error.message)}finally{button.disabled=false}
})

for(const input of document.querySelectorAll('.file-picker input[type="file"]'))input.addEventListener('change',()=>{
  const name=input.closest('.file-picker')?.querySelector('[data-file-name]')
  if(name)name.textContent=input.files?.[0]?.name||name.dataset.empty||'No file selected'
})

dashboardForm('.upload-form:not(.media-upload-form)', 'Validating package…', async form => {
  const file = form.querySelector('input[type="file"]').files[0]
  const { releaseId } = await mutate(`/v1/publisher/extensions/${encodeURIComponent(form.dataset.extensionId)}/releases`, file, 'application/vnd.vast.extension+zip')
  refreshDashboardRelease(releaseId)
})

dashboardForm('.media-upload-form', 'Uploading image…', async (form, _fields, status) => {
  const file = form.querySelector('input[type="file"]').files[0]
  const { extensionId, kind } = form.dataset
  await mutate(`/v1/publisher/extensions/${encodeURIComponent(extensionId)}/media?kind=${encodeURIComponent(kind)}`, file, file.type)
  form.reset()
  form.querySelector('[data-file-name]').textContent = 'No file selected'
  status.dataset.state = 'success'
  status.textContent = kind === 'icon' ? 'Catalog icon updated.' : 'Screenshot added.'
})
