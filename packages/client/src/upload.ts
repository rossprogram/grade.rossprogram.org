import { post } from './api.ts';

type Slot = { key: string; url: string; headers: Record<string, string> };

/** PUT a file to a presigned URL, reporting progress (fetch can't report upload progress). */
function putFile(slot: Slot, file: File, onProgress: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', slot.url);
    for (const [k, v] of Object.entries(slot.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error('Upload failed: network error'));
    xhr.send(file);
  });
}

export function kindOf(file: File): 'pdf' | 'tex' | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (name.endsWith('.tex')) return 'tex';
  return null;
}

/** Submit one file for an assignment: upload slot, direct upload to storage, confirm. */
export async function submitFile(assignmentId: string, file: File, onProgress: (f: number) => void): Promise<{ id: string }> {
  const kind = kindOf(file);
  if (!kind) throw new Error('Choose a PDF or a .tex file');
  const slot = await post<Slot>(`/api/assignments/${assignmentId}/submissions/upload`, {
    kind,
    size: file.size,
    name: file.name,
  });
  await putFile(slot, file, onProgress);
  return post(`/api/assignments/${assignmentId}/submissions`, { key: slot.key, kind, name: file.name });
}

/** A problem set as a PDF, or as TeX that the server compiles to one. */
export async function uploadProblemSet(assignmentId: string, file: File, onProgress: (f: number) => void): Promise<void> {
  const kind = kindOf(file);
  if (!kind) throw new Error('Choose a PDF or a .tex file for the problem set');
  const slot = await post<Slot>(`/api/assignments/${assignmentId}/problem-set/upload`, { size: file.size, kind });
  await putFile(slot, file, onProgress);
  await post(`/api/assignments/${assignmentId}/problem-set`, { key: slot.key, kind });
}
