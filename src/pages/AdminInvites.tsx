import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { SectionHeader } from '@/components/ui/section-header';
import { toast } from 'sonner';
import { Copy, Plus, Loader2, Trash2, ArrowLeft } from 'lucide-react';

const ADMIN_EMAIL = import.meta.env.VITE_ADMIN_EMAIL;

// Invite codes are only readable/writable by the server (the database gives
// signed-in users no direct access), so all changes go through the
// admin-only /api/admin/invites endpoints.
async function adminInvitesApi(path: string, init: RequestInit = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  const res = await fetch(`/api/admin/invites${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

interface InviteCode {
  id: string;
  code: string;
  label: string | null;
  used_by_email: string | null;
  used_at: string | null;
  created_at: string;
}

export default function AdminInvites() {
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [codes, setCodes] = useState<InviteCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [label, setLabel] = useState('');
  const [count, setCount] = useState(1);

  const isAdmin = user?.email === ADMIN_EMAIL;

  useEffect(() => {
    if (!authLoading && !isAdmin) {
      navigate('/dashboard');
    }
  }, [authLoading, isAdmin, navigate]);

  const fetchCodes = async () => {
    try {
      const data = await adminInvitesApi('');
      setCodes((data || []) as InviteCode[]);
    } catch {
      toast.error('Failed to load invite codes');
    }
    setLoading(false);
  };

  useEffect(() => {
    if (isAdmin) fetchCodes();
  }, [isAdmin]);

  const generateCode = () => {
    // Cryptographically random (Math.random is predictable). 32 symbols, so
    // each byte maps evenly with % 32.
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    return Array.from(bytes, b => chars[b % chars.length]).join('');
  };

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const rows = Array.from({ length: count }, () => ({
        code: generateCode(),
        label: label.trim() || null,
      }));
      await adminInvitesApi('', { method: 'POST', body: JSON.stringify({ codes: rows }) });
      toast.success(`${count} invite code${count > 1 ? 's' : ''} created`);
      setLabel('');
      setCount(1);
      await fetchCodes();
    } catch (err) {
      toast.error('Failed to create codes');
    } finally {
      setGenerating(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await adminInvitesApi(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setCodes(prev => prev.filter(c => c.id !== id));
      toast.success('Code deleted');
    } catch {
      toast.error('Failed to delete code');
    }
  };

  const copyCode = (code: string) => {
    navigator.clipboard.writeText(code);
    toast.success('Code copied');
  };

  if (authLoading || !isAdmin) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const unused = codes.filter(c => !c.used_at);
  const used = codes.filter(c => c.used_at);

  return (
    <div className="min-h-[100dvh] bg-background p-4 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" onClick={() => navigate('/dashboard')}>
            <ArrowLeft className="w-4 h-4" />
          </Button>
          <div>
            <h1 className="font-heading text-2xl font-bold">Invite Codes</h1>
            <p className="text-sm text-muted-foreground">Generate and manage access codes for new signups</p>
          </div>
        </div>

        <Card className="p-5 space-y-4">
          <h2 className="font-semibold">Generate New Codes</h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="label">Label (optional)</Label>
              <Input
                id="label"
                placeholder="Add an internal note"
                value={label}
                onChange={e => setLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="count">How many</Label>
              <Input
                id="count"
                type="number"
                min={1}
                max={50}
                value={count}
                onChange={e => setCount(Math.max(1, Math.min(50, Number(e.target.value))))}
              />
            </div>
          </div>
          <Button onClick={handleGenerate} disabled={generating} variant="accent">
            {generating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
            Generate {count > 1 ? `${count} codes` : 'code'}
          </Button>
        </Card>

        {loading ? (
          <div className="flex justify-center py-10">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-5">
            <div>
              <SectionHeader title="Available" count={unused.length} className="mb-3" />
              {unused.length === 0 ? (
                <EmptyState title="No unused codes" description="Generate an invite code above." />
              ) : (
                <div className="space-y-2">
                  {unused.map(c => (
                    <Card key={c.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                      <div className="min-w-0">
                        <span className="font-mono font-bold tracking-widest text-primary">{c.code}</span>
                        {c.label && <span className="ml-3 text-sm text-muted-foreground">{c.label}</span>}
                      </div>
                      <div className="flex gap-1 flex-shrink-0">
                        <Button variant="ghost" size="icon" onClick={() => copyCode(c.code)} title="Copy code">
                          <Copy className="w-4 h-4" />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => handleDelete(c.id)} title="Delete code">
                          <Trash2 className="w-4 h-4 text-destructive" />
                        </Button>
                      </div>
                    </Card>
                  ))}
                </div>
              )}
            </div>

            {used.length > 0 && (
              <div>
                <SectionHeader title="Used" count={used.length} className="mb-3" />
                <div className="space-y-2">
                  {used.map(c => (
                    <Card key={c.id} className="flex flex-wrap items-center justify-between gap-3 p-3 opacity-70">
                      <div className="min-w-0">
                        <span className="font-mono font-bold tracking-widest line-through text-muted-foreground">{c.code}</span>
                        {c.label && <span className="ml-3 text-sm text-muted-foreground">{c.label}</span>}
                        {c.used_by_email && (
                          <span className="ml-3 text-xs text-muted-foreground">Used by {c.used_by_email}</span>
                        )}
                      </div>
                      <Badge variant="outline" className="flex-shrink-0">Used</Badge>
                    </Card>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
