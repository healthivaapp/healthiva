'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { getCurrentUser, getSupabaseClient } from '@healthiva/supabase';
import { PortalLayout } from '../../../components/portal-layout';
import { PortalRouteGuard } from '../../../components/portal-route-guard';
import { PatientDirectory } from '../../../components/patients/patient-directory';
import { HealthivaScreenLoader } from '../../../components/healthiva-screen-loader';
import { useBranch } from '../../../context/branch-context';

function PatientsPageContent() {
  const searchParams = useSearchParams();
  const action = searchParams.get('action');

  return <PatientDirectory initialAction={action} />;
}

export default function ReceptionPatientsPage() {
  const router = useRouter();
  const [user, setUser] = useState<any>(null);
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
      setLoading(false);
    } catch {
      router.replace('/login');
    }
  }, [router]);

  useEffect(() => {
    checkAuth();

    let authSubscription: { unsubscribe: () => void } | null = null;
    try {
      const supabase = getSupabaseClient();
      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT' || !session) {
          router.replace('/login');
        } else if (session?.user) {
          setUser(session.user);
          setLoading(false);
        }
      });
      authSubscription = data?.subscription || null;
    } catch (err) {
      console.warn('[Reception Patients Auth Listener]:', err);
    }

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        checkAuth();
      }
    };
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      authSubscription?.unsubscribe();
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [checkAuth, router]);

  if (loading || branchLoading) {
    return (
      <HealthivaScreenLoader
        message="Loading Patient Directory..."
        subMessage="Preparing records, demographic indices, and branch scopes"
        fullScreen
      />
    );
  }

  return (
    <PortalRouteGuard portal="reception">
      <PortalLayout
        user={user}
        defaultPortal="receptionist"
        activePath="patients"
        pageTitle="Patients"
        pageSubtitle="Manage patient records, registrations, and cross-branch visit history."
      >
        <React.Suspense
          fallback={
            <HealthivaScreenLoader
              message="Loading Patients..."
              subMessage="Fetching patient directory"
            />
          }
        >
          <div className="w-full">
            <PatientsPageContent />
          </div>
        </React.Suspense>
      </PortalLayout>
    </PortalRouteGuard>
  );
}
