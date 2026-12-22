'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { getCurrentUser } from '@healthiva/supabase';
import { PortalLayout } from '@/components/portal-layout';
import { PortalRouteGuard } from '@/components/portal-route-guard';
import { HealthivaScreenLoader } from '@/components/healthiva-screen-loader';
import { useBranch } from '@/context/branch-context';
import { TokensCheckinsDashboard } from '@/components/patients/tokens-checkins-dashboard';

export default function TokensCheckinsPage() {
  const router = useRouter();
  const [user, setUser] = useState<{ id: string; email?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const { loading: branchLoading } = useBranch();

  const checkAuth = useCallback(async () => {
    try {
      const currentUser = await getCurrentUser();
      if (!currentUser) {
        router.replace('/login');
        return;
      }
      setUser(currentUser);
    } catch {
      router.replace('/login');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    const t = setTimeout(() => {
      void checkAuth();
    }, 0);
    return () => clearTimeout(t);
  }, [checkAuth]);

  if (loading || branchLoading) {
    return (
      <HealthivaScreenLoader
        message="Loading Tokens & Check-ins..."
        subMessage="Preparing live queue board and branch scopes"
        fullScreen
      />
    );
  }

  return (
    <PortalRouteGuard portal="reception">
      <PortalLayout
        user={user}
        defaultPortal="receptionist"
        activePath="tokens"
        pageTitle="Tokens & Check-ins"
        pageSubtitle="Manage live queue stages, pending cases, and walk-in/appointment check-ins."
      >
        <div className="w-full">
          <TokensCheckinsDashboard />
        </div>
      </PortalLayout>
    </PortalRouteGuard>
  );
}
