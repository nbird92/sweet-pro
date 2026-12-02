import { useState } from 'react';
import { Person, Location, PERMISSION_GROUPS, Department, REQUIRED_DEPARTMENTS } from '../types';
import { Plus, Users, Building2, Trash2 } from 'lucide-react';
import PageBanner from './PageBanner';
import { PageToolbar } from './PageShell';
import DataTable, { RowAction } from './DataTable';
import DetailModal, { DetailRow, DetailField } from './DetailModal';
import type { SheetSpec } from '../utils/exportExcel';
import PermissionsTable from './PermissionsTable';
import type { PermissionMatrix } from '../firebaseDb';

interface PeoplePageProps {
  people: Person[];
  /** Active locations — options for a person's Default Location. */
  locations: Location[];
  onAddPerson: (person: Person) => void;
  onUpdatePerson: (person: Person) => void;
  onDeletePerson: (personId: string) => void;
  /** Departments table rows, and every department name in use (picker options). */
  departments: Department[];
  departmentNames: string[];
  onSaveDepartment: (dep: Department, previousName?: string) => void;
  onDeleteDepartment: (id: string) => void;
  /** Permissions table (one row per permission category). */
  permissionPages: string[];
  permissionMatrix: PermissionMatrix;
  canManagePermissions: boolean;
  onSavePermissions: (m: PermissionMatrix) => Promise<void>;
}

interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}

function SearchInput({ value, onChange, placeholder }: SearchInputProps) {
  return (
    <input
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className="w-full px-4 py-2 border border-[#141414] bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#141414]"
    />
  );
}

/** Departments app features depend on — names fixed, never deleted. */
const isRequiredDepartment = (name?: string) => (REQUIRED_DEPARTMENTS as readonly string[]).includes((name || '').trim());
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const emptyPerson = (department: string): Person => ({
  id: `PERSON-${Date.now()}`,
  name: '',
  email: '',
  phone: '',
  department,
  salespersonNumber: '',
  position: '',
  defaultLocation: '',
  notes: '',
});

export default function PeoplePage({
  people,
  locations,
  onAddPerson,
  onUpdatePerson,
  onDeletePerson,
  departments,
  departmentNames,
  onSaveDepartment,
  onDeleteDepartment,
  permissionPages,
  permissionMatrix,
  canManagePermissions,
  onSavePermissions,
}: PeoplePageProps) {
  const [searchTerm, setSearchTerm] = useState('');
  // Standardized DataTable + DetailModal state (replaces the old separate
  // Add/Edit modals + the row Actions column).
  const [personDraft, setPersonDraft] = useState<Person | null>(null);
  const [personMode, setPersonMode] = useState<'view' | 'edit' | 'add'>('view');

  const canSave = !!personDraft && !!personDraft.name.trim() && !!personDraft.email.trim() && !!personDraft.department;

  // ── Departments table ──
  const [deptDraft, setDeptDraft] = useState<Department | null>(null);
  const [deptMode, setDeptMode] = useState<'view' | 'edit' | 'add'>('view');
  const [deptOriginalName, setDeptOriginalName] = useState('');
  const peopleIn = (name: string) => people.filter(p => (p.department || '').trim().toLowerCase() === name.trim().toLowerCase());
  const managerName = (id?: string) => people.find(p => p.id === id)?.name || '';
  const deptNameTaken = !!deptDraft && departments.some(d => d.id !== deptDraft.id && d.name.trim().toLowerCase() === deptDraft.name.trim().toLowerCase());
  const canSaveDept = !!deptDraft && !!deptDraft.name.trim() && !deptNameTaken;
  const deptBuiltin = !!deptDraft && deptMode !== 'add' && isRequiredDepartment(deptOriginalName);
  /** Why a department can't be deleted (null = it can). */
  const deptDeleteBlocker = (d: Department): string | null => {
    if (isRequiredDepartment(d.name)) return 'Required by app features — it can\'t be deleted.';
    const n = peopleIn(d.name).length;
    if (n) return `${n} ${n === 1 ? 'person is' : 'people are'} in this department — move them to another department first.`;
    return null;
  };
  const confirmDeleteDept = (d: Department) => {
    const blocked = deptDeleteBlocker(d);
    if (blocked) { window.alert(blocked); return; }
    if (window.confirm(`Delete the ${d.name} department? This cannot be undone.`)) onDeleteDepartment(d.id);
  };

  const filteredPeople = people.filter(p =>
    p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    p.email.toLowerCase().includes(searchTerm.toLowerCase()) ||
    p.department.toLowerCase().includes(searchTerm.toLowerCase()) ||
    (p.position || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
    (p.permission || '').toLowerCase().includes(searchTerm.toLowerCase())
  );

  const peopleExportSheets = (): SheetSpec[] => [{
    sheetName: 'People',
    title: 'People Management',
    subtitle: `Generated ${new Date().toLocaleDateString()} | ${people.length} people`,
    columns: [
      { header: 'Name', key: 'name' },
      { header: 'Email', key: 'email' },
      { header: 'Phone', key: 'phone' },
      { header: 'Position', key: 'position' },
      { header: 'Department', key: 'department' },
      { header: 'Permission', key: 'permission' },
      { header: 'Default Location', key: 'defaultLocation' },
      { header: 'Sales #', key: 'salespersonNumber' },
      { header: 'Notes', key: 'notes' },
    ],
    rows: people as any[],
  }];

  return (
    <div>
      <PageBanner
        icon={<Users size={18} />}
        title="People Management"
        count={filteredPeople.length}
        exportSheets={peopleExportSheets}
        exportFileName="People"
      >
        <button
          onClick={() => { setPersonDraft(emptyPerson(departmentNames.includes('operations') ? 'operations' : (departmentNames[0] || ''))); setPersonMode('add'); }}
          className="px-3 py-1.5 bg-white/10 text-[#E4E3E0] text-[10px] font-bold uppercase hover:bg-white/20 transition-colors flex items-center gap-2"
        >
          <Plus size={12} /> Add Person
        </button>
      </PageBanner>
      <PageToolbar
        search={{ value: searchTerm, onChange: setSearchTerm, placeholder: 'Search by name, email or department…' }}
      />
    <main className="flex-1 p-6 overflow-auto">


      {/* People — standardized DataTable + DetailModal. */}
      <div className="mt-6">
        <DataTable<Person>
          variant="page"
          title="People"
          icon={<Users size={14} />}
          columns={[
            { key: 'name', label: 'Name', bold: true },
            { key: 'email', label: 'Email' },
            { key: 'phone', label: 'Phone', render: (p) => p.phone || '-' },
            { key: 'position', label: 'Position', render: (p) => p.position || '-' },
            { key: 'department', label: 'Department', render: (p) => <span className="uppercase">{p.department}</span> },
            { key: 'permission', label: 'Permission', render: (p) => p.permission || '-' },
            { key: 'defaultLocation', label: 'Default Location', render: (p) => p.defaultLocation || '-' },
            { key: 'salespersonNumber', label: 'Sales #', render: (p) => p.salespersonNumber || '-' },
          ]}
          rows={filteredPeople}
          getRowKey={(p) => p.id}
          onRowClick={(p) => { setPersonDraft({ ...p }); setPersonMode('view'); }}
          emptyMessage="No people found."
          defaultSortKey="name"
        />
      </div>

      <DetailModal
        tableName="People"
        icon={<Users size={14} />}
        isOpen={!!personDraft}
        mode={personMode}
        onClose={() => setPersonDraft(null)}
        onEdit={() => setPersonMode('edit')}
        onSave={() => {
          if (!personDraft || !canSave) return;
          if (personMode === 'add') {
            onAddPerson(personDraft);
          } else {
            onUpdatePerson(personDraft);
          }
          setPersonDraft(null);
        }}
        onDelete={personMode === 'add' ? undefined : () => {
          if (!personDraft) return;
          onDeletePerson(personDraft.id);
          setPersonDraft(null);
        }}
        deleteConfirmMessage={personDraft ? `Delete ${personDraft.name || 'this person'}? This cannot be undone.` : undefined}
        saveDisabled={!canSave}
      >
        {personDraft && (
          personMode === 'view' ? (
            <>
              <DetailRow label="Name" value={personDraft.name} bold />
              <DetailRow label="Email" value={personDraft.email} />
              <DetailRow label="Phone" value={personDraft.phone} />
              <DetailRow label="Position" value={personDraft.position} />
              <DetailRow label="Department" value={<span className="uppercase">{personDraft.department}</span>} />
              <DetailRow label="Permission" value={personDraft.permission} />
              <DetailRow label="Default Location" value={personDraft.defaultLocation} />
              {personDraft.department === 'sales' && <DetailRow label="Sales Person Number" value={personDraft.salespersonNumber} />}
              <DetailRow label="Notes" value={personDraft.notes} />
            </>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <DetailField label="Name" required>
                  <input
                    type="text"
                    value={personDraft.name}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, name: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                    placeholder="Full Name"
                  />
                </DetailField>
                <DetailField label="Email" required>
                  <input
                    type="email"
                    value={personDraft.email}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, email: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                    placeholder="Email Address"
                  />
                </DetailField>
                <DetailField label="Phone">
                  <input
                    type="tel"
                    value={personDraft.phone || ''}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, phone: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                    placeholder="Phone Number"
                  />
                </DetailField>
                <DetailField label="Position">
                  <input
                    type="text"
                    value={personDraft.position || ''}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, position: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                    placeholder="e.g., Logistics Coordinator"
                  />
                </DetailField>
                <DetailField label="Permission">
                  <select
                    value={personDraft.permission || ''}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, permission: e.target.value as Person['permission'] } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                  >
                    <option value="">— None —</option>
                    {PERMISSION_GROUPS.map(g => <option key={g} value={g}>{g}</option>)}
                  </select>
                </DetailField>
                <DetailField label="Default Location">
                  <select
                    value={personDraft.defaultLocation || ''}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, defaultLocation: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                  >
                    <option value="">— None —</option>
                    {locations.map(l => <option key={l.id} value={l.name}>{l.name}</option>)}
                    {/* Keep a since-retired location visible so it isn't silently dropped. */}
                    {personDraft.defaultLocation && !locations.some(l => l.name === personDraft.defaultLocation) && (
                      <option value={personDraft.defaultLocation}>{personDraft.defaultLocation} (inactive)</option>
                    )}
                  </select>
                </DetailField>
                <DetailField label="Department" required>
                  <select
                    value={personDraft.department}
                    onChange={(e) => setPersonDraft(d => d ? { ...d, department: e.target.value as Person['department'] } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                  >
                    {departmentNames.map(dept => (
                      <option key={dept} value={dept}>{titleCase(dept)}</option>
                    ))}
                  </select>
                </DetailField>
                {personDraft.department === 'sales' && (
                  <DetailField label="Sales Person Number">
                    <input
                      type="text"
                      value={personDraft.salespersonNumber || ''}
                      onChange={(e) => setPersonDraft(d => d ? { ...d, salespersonNumber: e.target.value } : d)}
                      className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                      placeholder="e.g., SP-001"
                    />
                  </DetailField>
                )}
              </div>
              <DetailField label="Notes">
                <textarea
                  value={personDraft.notes || ''}
                  onChange={(e) => setPersonDraft(d => d ? { ...d, notes: e.target.value } : d)}
                  className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm h-20 resize-none outline-none focus:bg-white"
                  placeholder="Additional notes..."
                />
              </DetailField>
            </div>
          )
        )}
      </DetailModal>

      {/* Departments — the options for a person's Department. The built-ins drive
          app features, so their names are fixed and they can't be deleted. */}
      <div className="mt-8">
        <DataTable<Department>
          title="Departments"
          icon={<Building2 size={14} />}
          storageKey="departments"
          columns={[
            { key: 'name', label: 'Department', bold: true, render: (d) => <span className="uppercase">{d.name}</span> },
            { key: 'description', label: 'Description', render: (d) => d.description || '-' },
            { key: 'teamEmail', label: 'Team Email', render: (d) => d.teamEmail || '-' },
            { key: 'managerId', label: 'Manager', sortValue: (d) => managerName(d.managerId), render: (d) => managerName(d.managerId) || '-' },
            { key: 'people', label: 'People', align: 'right', mono: true, sortValue: (d) => peopleIn(d.name).length, render: (d) => String(peopleIn(d.name).length) },
            { key: 'type', label: 'Type', sortValue: (d) => (isRequiredDepartment(d.name) ? 0 : 1), render: (d) => (isRequiredDepartment(d.name) ? 'Required' : 'Optional') },
          ]}
          rows={departments}
          rowActions={(d) => {
            const blocked = deptDeleteBlocker(d);
            return blocked
              ? <span title={blocked} className="inline-block p-1 opacity-25 cursor-not-allowed"><Trash2 size={13} /></span>
              : <RowAction icon={<Trash2 size={13} />} title={`Delete the ${d.name} department`} tone="danger" onClick={() => confirmDeleteDept(d)} />;
          }}
          getRowKey={(d) => d.id}
          onRowClick={(d) => { setDeptDraft({ ...d }); setDeptOriginalName(d.name); setDeptMode('view'); }}
          onAdd={() => { setDeptDraft({ id: `DEPT-${Date.now()}`, name: '' }); setDeptOriginalName(''); setDeptMode('add'); }}
          addLabel="Add Department"
          emptyMessage="No departments yet."
          defaultSortKey="name"
        />
      </div>

      <DetailModal
        tableName="Departments"
        icon={<Building2 size={14} />}
        isOpen={!!deptDraft}
        mode={deptMode}
        onClose={() => setDeptDraft(null)}
        onEdit={() => setDeptMode('edit')}
        onSave={() => {
          if (!deptDraft || !canSaveDept) return;
          onSaveDepartment(deptDraft, deptMode === 'add' ? undefined : deptOriginalName);
          setDeptDraft(null);
        }}
        onDelete={deptDraft && deptMode !== 'add' && !deptDeleteBlocker({ ...deptDraft, name: deptOriginalName })
          ? () => { onDeleteDepartment(deptDraft.id); setDeptDraft(null); }
          : undefined}
        deleteConfirmMessage={deptDraft ? `Delete the ${deptDraft.name || 'this'} department? This cannot be undone.` : undefined}
        saveDisabled={!canSaveDept}
      >
        {deptDraft && (
          deptMode === 'view' ? (
            <>
              <DetailRow label="Department" value={<span className="uppercase">{deptDraft.name}</span>} bold />
              <DetailRow label="Description" value={deptDraft.description} />
              <DetailRow label="Team Email" value={deptDraft.teamEmail} />
              <DetailRow label="Manager" value={managerName(deptDraft.managerId)} />
              <DetailRow label="People" value={peopleIn(deptDraft.name).map(p => p.name).join(', ') || '—'} />
              <DetailRow label="Type" value={isRequiredDepartment(deptDraft.name) ? 'Required (used by app features — name fixed, cannot be deleted)' : 'Optional'} />
              {deptDeleteBlocker(deptDraft) && !isRequiredDepartment(deptDraft.name) && (
                <div className="text-[10px] opacity-60">{deptDeleteBlocker(deptDraft)}</div>
              )}
            </>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <DetailField label="Department" required>
                  <input
                    type="text"
                    value={deptDraft.name}
                    disabled={deptBuiltin}
                    onChange={(e) => setDeptDraft(d => d ? { ...d, name: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white disabled:opacity-60"
                    placeholder="e.g. Finance"
                  />
                  {deptBuiltin && <div className="text-[10px] opacity-60 mt-1">Required department — the name is used by app features and can't change.</div>}
                  {deptNameTaken && <div className="text-[10px] text-red-600 mt-1">A department with this name already exists.</div>}
                  {!deptBuiltin && deptMode === 'edit' && deptOriginalName && deptDraft.name.trim() && deptDraft.name.trim() !== deptOriginalName && peopleIn(deptOriginalName).length > 0 && (
                    <div className="text-[10px] text-amber-700 mt-1">Its {peopleIn(deptOriginalName).length} people move to the new name.</div>
                  )}
                </DetailField>
                <DetailField label="Team Email">
                  <input
                    type="email"
                    value={deptDraft.teamEmail || ''}
                    onChange={(e) => setDeptDraft(d => d ? { ...d, teamEmail: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                    placeholder="team@sucro.ca"
                  />
                </DetailField>
                <DetailField label="Manager">
                  <select
                    value={deptDraft.managerId || ''}
                    onChange={(e) => setDeptDraft(d => d ? { ...d, managerId: e.target.value } : d)}
                    className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm outline-none focus:bg-white"
                  >
                    <option value="">— None —</option>
                    {[...people].sort((a, b) => a.name.localeCompare(b.name)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </DetailField>
              </div>
              <DetailField label="Description">
                <textarea
                  value={deptDraft.description || ''}
                  onChange={(e) => setDeptDraft(d => d ? { ...d, description: e.target.value } : d)}
                  className="w-full bg-[#F5F5F5] border border-[#141414] p-3 text-sm h-20 resize-none outline-none focus:bg-white"
                  placeholder="What this department does…"
                />
              </DetailField>
            </div>
          )
        )}
      </DetailModal>

      {/* Permissions — one row per permission category; View / Edit per page. */}
      <div className="mt-8">
        <PermissionsTable pages={permissionPages} matrix={permissionMatrix} people={people}
          canManage={canManagePermissions} onSave={onSavePermissions} />
      </div>
    </main>
    </div>
  );
}
