import ProjectConnectorsPage from "@/components/(playground)/organisation/project-connectors-page";

export default async function ProjectConnectorsRoutePage(
	props: {
		params: Promise<{ projectId: string }>;
	}
) {
	const params = await props.params;
	return <ProjectConnectorsPage projectId={params.projectId} />;
}
