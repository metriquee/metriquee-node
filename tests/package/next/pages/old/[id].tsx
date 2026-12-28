export function getServerSideProps({ params }: { params: { id: string } }) {
  if (params.id === "bad") throw new Error("page failed");
  return { props: params };
}

export default function Page({ id }: { id: string }) {
  return <p>{id}</p>;
}
